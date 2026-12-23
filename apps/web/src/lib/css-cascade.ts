/**
 * A small CSS cascade model for stylesheet tests.
 *
 * Tests that only check "a rule exists" miss rules that lose the cascade (web-3's search chip, Wave 64).
 * This module parses the real stylesheets, then answers: for this element chain, at this viewport, which
 * declaration wins, and what is its value in px?
 *
 * What it handles: rule order across files, specificity (ids, classes, attributes, tags), !important,
 * @media (width, hover, pointer, reduced motion), comma selector lists, descendant and child combinators,
 * padding/margin/inset shorthands, calc(), env(), var() with fallbacks, min(), max().
 *
 * What it will not guess: pseudo-classes, sibling combinators, unknown media features and unknown at-rules.
 * A rule that uses them and touches the element is returned in `unknown`, so a test can fail loudly
 * instead of passing on a model that is incomplete.
 */

export interface Decl {
  prop: string;
  value: string;
  important: boolean;
}

export interface Rule {
  selector: string;
  decls: Decl[];
  /** Enclosing at-rules, outermost first, for example "@media (max-width: 767px)". */
  conditions: string[];
  order: number;
  file: string;
}

export interface Env {
  width: number;
  hover: boolean;
  coarse: boolean;
  reducedMotion: boolean;
}

export interface Node {
  tag?: string;
  classes?: string[];
  attrs?: Record<string, string>;
}

type Tri = boolean | null;

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

export function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function skipString(s: string, i: number): number {
  const quote = s.charAt(i);
  let j = i + 1;
  while (j < s.length) {
    const c = s.charAt(j);
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === quote) return j + 1;
    j += 1;
  }
  return s.length;
}

/** Index of the first character in `stops` outside parentheses, brackets and strings, or -1. */
function findTop(s: string, from: number, stops: string): number {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s.charAt(i);
    if (c === '"' || c === "'") {
      i = skipString(s, i) - 1;
      continue;
    }
    if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && stops.includes(c)) return i;
  }
  return -1;
}

function matchBrace(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s.charAt(i);
    if (c === '"' || c === "'") {
      i = skipString(s, i) - 1;
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return s.length;
}

function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (;;) {
    const at = findTop(s, start, sep);
    if (at < 0) {
      out.push(s.slice(start));
      return out;
    }
    out.push(s.slice(start, at));
    start = at + 1;
  }
}

function parseDecls(body: string): Decl[] {
  const decls: Decl[] = [];
  for (const part of splitTop(body, ';')) {
    const colon = findTop(part, 0, ':');
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    let value = part.slice(colon + 1).trim();
    if (!prop || !value) continue;
    const important = /\s*!important\s*$/i.test(value);
    if (important) value = value.replace(/\s*!important\s*$/i, '').trim();
    decls.push({ prop, value, important });
  }
  return decls;
}

const SKIPPED_AT_RULES = /^(-\w+-)?keyframes$|^font-face$|^page$|^property$|^counter-style$/;

function parseInto(s: string, conditions: string[], file: string, rules: Rule[], counter: { n: number }): void {
  let pos = 0;
  while (pos < s.length) {
    while (pos < s.length && /\s/.test(s.charAt(pos))) pos += 1;
    if (pos >= s.length) return;
    if (s.charAt(pos) === '}') {
      pos += 1;
      continue;
    }
    const stop = findTop(s, pos, '{;}');
    if (stop < 0) return;
    const prelude = s.slice(pos, stop).trim();
    const ch = s.charAt(stop);
    if (ch !== '{') {
      pos = stop + 1;
      continue;
    }
    const end = matchBrace(s, stop);
    const body = s.slice(stop + 1, end);
    if (prelude.startsWith('@')) {
      const m = /^@([a-zA-Z-]+)\s*([\s\S]*)$/.exec(prelude);
      const name = (m?.[1] ?? '').toLowerCase();
      const rest = (m?.[2] ?? '').trim();
      if (!SKIPPED_AT_RULES.test(name)) {
        parseInto(body, [...conditions, `@${name} ${rest}`.trim()], file, rules, counter);
      }
    } else {
      const decls = parseDecls(body);
      const order = counter.n++;
      for (const selector of splitTop(prelude, ',')) {
        const sel = selector.trim();
        if (sel) rules.push({ selector: sel, decls, conditions, order, file });
      }
    }
    pos = end + 1;
  }
}

/** Parse several stylesheets in load order. Later files win ties. */
export function parseStylesheets(sheets: Array<{ file: string; css: string }>): Rule[] {
  const rules: Rule[] = [];
  const counter = { n: 0 };
  for (const sheet of sheets) parseInto(stripComments(sheet.css), [], sheet.file, rules, counter);
  return rules;
}

/* ------------------------------------------------------------------ */
/* Media queries                                                       */
/* ------------------------------------------------------------------ */

function px(value: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)px\s*$/.exec(value);
  return m ? Number(m[1]) : null;
}

function mediaFeature(feature: string, value: string | null, env: Env): Tri {
  const v = value?.trim().toLowerCase() ?? null;
  switch (feature.trim().toLowerCase()) {
    case 'max-width': {
      const n = v === null ? null : px(v);
      return n === null ? null : env.width <= n;
    }
    case 'min-width': {
      const n = v === null ? null : px(v);
      return n === null ? null : env.width >= n;
    }
    case 'hover':
    case 'any-hover':
      return v === 'none' ? !env.hover : v === 'hover' ? env.hover : null;
    case 'pointer':
    case 'any-pointer':
      return v === 'coarse' ? env.coarse : v === 'fine' ? !env.coarse : v === 'none' ? false : null;
    case 'prefers-reduced-motion':
      return v === 'reduce' ? env.reducedMotion : v === 'no-preference' ? !env.reducedMotion : null;
    default:
      return null;
  }
}

function andTri(values: Tri[]): Tri {
  if (values.some((x) => x === false)) return false;
  return values.some((x) => x === null) ? null : true;
}

function orTri(values: Tri[]): Tri {
  if (values.some((x) => x === true)) return true;
  return values.some((x) => x === null) ? null : false;
}

export function mediaMatches(query: string, env: Env): Tri {
  const alternatives = splitTop(query, ',').map((part) => {
    let text = part.trim().replace(/^only\s+/i, '');
    if (/^not\s/i.test(text)) return null;
    const terms = text.split(/\s+and\s+/i).map((term) => {
      const t = term.trim();
      if (/^(screen|all)$/i.test(t)) return true;
      if (/^print$/i.test(t)) return false;
      const m = /^\(\s*([\w-]+)\s*(?::\s*([^)]*))?\)$/.exec(t);
      return m ? mediaFeature(m[1] ?? '', m[2] ?? null, env) : null;
    });
    return andTri(terms);
  });
  return orTri(alternatives);
}

function conditionsMatch(conditions: string[], env: Env): Tri {
  return andTri(
    conditions.map((c) => {
      const m = /^@media\s*([\s\S]*)$/i.exec(c);
      return m ? mediaMatches(m[1] ?? '', env) : null;
    }),
  );
}

/* ------------------------------------------------------------------ */
/* Selectors                                                           */
/* ------------------------------------------------------------------ */

type Simple =
  | { kind: 'tag'; name: string }
  | { kind: 'class'; name: string }
  | { kind: 'id'; name: string }
  | { kind: 'attr'; name: string; op: string | null; value: string }
  | { kind: 'any' };

interface ParsedSelector {
  compounds: Simple[][];
  combinators: Array<'descendant' | 'child'>;
  specificity: [number, number, number];
}

const IDENT = /^-?[_a-zA-Z][\w-]*/;

function parseSelector(selector: string): ParsedSelector | null {
  const compounds: Simple[][] = [];
  const combinators: Array<'descendant' | 'child'> = [];
  const spec: [number, number, number] = [0, 0, 0];
  let i = 0;
  const s = selector.trim();
  while (i < s.length) {
    const compound: Simple[] = [];
    while (i < s.length && !/[\s>+~]/.test(s.charAt(i))) {
      const c = s.charAt(i);
      if (c === '.' || c === '#') {
        const m = IDENT.exec(s.slice(i + 1));
        if (!m) return null;
        compound.push({ kind: c === '.' ? 'class' : 'id', name: m[0] });
        spec[c === '.' ? 1 : 0] += 1;
        i += 1 + m[0].length;
      } else if (c === '[') {
        // Find the matching ']' directly: findTop treats brackets as nesting, so it never stops on one.
        let close = -1;
        for (let k = i + 1; k < s.length; k++) {
          const q = s.charAt(k);
          if (q === '"' || q === "'") {
            k = skipString(s, k) - 1;
            continue;
          }
          if (q === ']') {
            close = k;
            break;
          }
        }
        const inner = s.slice(i + 1, close < 0 ? s.length : close);
        const m = /^\s*([\w-]+)\s*(?:([~|^$*]?=)\s*("[^"]*"|'[^']*'|[^\s\]]+)(?:\s+[iIsS])?)?\s*$/.exec(inner);
        if (!m || close < 0) return null;
        const raw = m[3] ?? '';
        compound.push({
          kind: 'attr',
          name: (m[1] ?? '').toLowerCase(),
          op: m[2] ?? null,
          value: raw.replace(/^["']|["']$/g, ''),
        });
        spec[1] += 1;
        i = close + 1;
      } else if (c === '*') {
        compound.push({ kind: 'any' });
        i += 1;
      } else if (/[_a-zA-Z-]/.test(c) && compound.length === 0) {
        const m = IDENT.exec(s.slice(i));
        if (!m) return null;
        compound.push({ kind: 'tag', name: m[0].toLowerCase() });
        spec[2] += 1;
        i += m[0].length;
      } else {
        // Pseudo-classes, pseudo-elements, escapes, nesting: not modelled.
        return null;
      }
    }
    if (compound.length === 0) return null;
    compounds.push(compound);
    let sawSpace = false;
    while (i < s.length && /\s/.test(s.charAt(i))) {
      sawSpace = true;
      i += 1;
    }
    if (i >= s.length) break;
    const c = s.charAt(i);
    if (c === '>') {
      combinators.push('child');
      i += 1;
      while (i < s.length && /\s/.test(s.charAt(i))) i += 1;
    } else if (c === '+' || c === '~') {
      return null;
    } else if (sawSpace) {
      combinators.push('descendant');
    } else {
      return null;
    }
  }
  if (compounds.length === 0) return null;
  return { compounds, combinators, specificity: spec };
}

function attrMatches(node: Node, a: Extract<Simple, { kind: 'attr' }>): boolean {
  const actual = node.attrs?.[a.name];
  if (actual === undefined) return false;
  switch (a.op) {
    case null:
      return true;
    case '=':
      return actual === a.value;
    case '~=':
      return actual.split(/\s+/).includes(a.value);
    case '^=':
      return a.value !== '' && actual.startsWith(a.value);
    case '$=':
      return a.value !== '' && actual.endsWith(a.value);
    case '*=':
      return a.value !== '' && actual.includes(a.value);
    case '|=':
      return actual === a.value || actual.startsWith(`${a.value}-`);
    default:
      return false;
  }
}

function compoundMatches(compound: Simple[], node: Node): boolean {
  return compound.every((simple) => {
    switch (simple.kind) {
      case 'any':
        return true;
      case 'tag':
        return node.tag?.toLowerCase() === simple.name;
      case 'class':
        return node.classes?.includes(simple.name) ?? false;
      case 'id':
        return node.attrs?.id === simple.name;
      case 'attr':
        return attrMatches(node, simple);
    }
  });
}

function matchAt(sel: ParsedSelector, index: number, chain: Node[], pos: number): boolean {
  const node = chain[pos];
  const compound = sel.compounds[index];
  if (!node || !compound || !compoundMatches(compound, node)) return false;
  if (index === 0) return true;
  if (sel.combinators[index - 1] === 'child') return pos > 0 && matchAt(sel, index - 1, chain, pos - 1);
  for (let p = pos - 1; p >= 0; p--) if (matchAt(sel, index - 1, chain, p)) return true;
  return false;
}

/** True or false for modelled selectors, null when the selector uses something this model does not handle. */
export function selectorMatches(selector: string, chain: Node[]): Tri {
  const parsed = parseSelector(selector);
  if (!parsed) return null;
  return matchAt(parsed, parsed.compounds.length - 1, chain, chain.length - 1);
}

export function specificityOf(selector: string): [number, number, number] | null {
  return parseSelector(selector)?.specificity ?? null;
}

/* ------------------------------------------------------------------ */
/* Cascade                                                             */
/* ------------------------------------------------------------------ */

const BOX = ['top', 'right', 'bottom', 'left'] as const;

function expandBox(value: string): [string, string, string, string] | null {
  const parts = splitTop(value.trim().replace(/\s+/g, ' '), ' ').filter(Boolean);
  const [a, b, c, d] = parts;
  if (a === undefined) return null;
  if (parts.length === 1) return [a, a, a, a];
  if (parts.length === 2 && b !== undefined) return [a, b, a, b];
  if (parts.length === 3 && b !== undefined && c !== undefined) return [a, b, c, b];
  if (parts.length === 4 && b !== undefined && c !== undefined && d !== undefined) return [a, b, c, d];
  return null;
}

/** The value one declaration gives to `prop`, or null when it does not set it. */
function declValue(decl: Decl, prop: string): string | null {
  if (decl.prop === prop) return decl.value;
  const m = /^(padding|margin|inset)-(top|right|bottom|left)$/.exec(prop);
  const family = m?.[1];
  const side = m?.[2];
  if (family && side && decl.prop === family) {
    const box = expandBox(decl.value);
    return box ? (box[BOX.indexOf(side as (typeof BOX)[number])] ?? null) : null;
  }
  const bare = /^(top|right|bottom|left)$/.exec(prop);
  if (bare && decl.prop === 'inset') {
    const box = expandBox(decl.value);
    return box ? (box[BOX.indexOf(prop as (typeof BOX)[number])] ?? null) : null;
  }
  return null;
}

/** Within one rule the last important declaration wins, otherwise the last normal one. */
function ruleValue(rule: Rule, prop: string): { value: string; important: boolean } | null {
  let normal: string | null = null;
  let important: string | null = null;
  for (const decl of rule.decls) {
    const v = declValue(decl, prop);
    if (v === null) continue;
    if (decl.important) important = v;
    else normal = v;
  }
  if (important !== null) return { value: important, important: true };
  return normal !== null ? { value: normal, important: false } : null;
}

export interface Resolution {
  /** Raw winning value, or null when nothing matching sets the property. */
  value: string | null;
  winner: Rule | null;
  /** Rules that touch this element and set the property but could not be evaluated. */
  unknown: Rule[];
}

function mentionsNode(selector: string, node: Node | undefined): boolean {
  if (!node) return false;
  return (node.classes ?? []).some((c) => selector.includes(`.${c}`));
}

function cmp(a: [number, number, number, number, number], b: [number, number, number, number, number]): number {
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function resolveProperty(rules: Rule[], chain: Node[], env: Env, prop: string): Resolution {
  let best: { rule: Rule; value: string; key: [number, number, number, number, number] } | null = null;
  const unknown: Rule[] = [];
  const last = chain[chain.length - 1];
  for (const rule of rules) {
    const own = ruleValue(rule, prop);
    if (!own) continue;
    const media = conditionsMatch(rule.conditions, env);
    if (media === false) continue;
    const parsed = parseSelector(rule.selector);
    const matched: Tri = parsed ? matchAt(parsed, parsed.compounds.length - 1, chain, chain.length - 1) : null;
    if (matched === false) continue;
    if (media === null || matched === null) {
      if (mentionsNode(rule.selector, last)) unknown.push(rule);
      continue;
    }
    const spec = parsed?.specificity ?? [0, 0, 0];
    const key: [number, number, number, number, number] = [own.important ? 1 : 0, spec[0], spec[1], spec[2], rule.order];
    if (!best || cmp(key, best.key) > 0) best = { rule, value: own.value, key };
  }
  return { value: best?.value ?? null, winner: best?.rule ?? null, unknown };
}

/** Value of a custom property, inherited from the nearest ancestor that sets it. */
export function customProperty(rules: Rule[], chain: Node[], env: Env, name: string): string | null {
  for (let k = chain.length; k >= 1; k--) {
    const r = resolveProperty(rules, chain.slice(0, k), env, name);
    if (r.value !== null) return r.value;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Lengths                                                             */
/* ------------------------------------------------------------------ */

class LengthParser {
  private i = 0;
  constructor(
    private readonly s: string,
    private readonly vars: (name: string) => string | null,
    private readonly depth: number,
  ) {}

  done(): boolean {
    this.ws();
    return this.i >= this.s.length;
  }

  private ws(): void {
    while (this.i < this.s.length && /\s/.test(this.s.charAt(this.i))) this.i += 1;
  }

  sum(): number | null {
    let total = this.product();
    for (;;) {
      this.ws();
      const op = this.s.charAt(this.i);
      if (op !== '+' && op !== '-') return total;
      this.i += 1;
      const rhs = this.product();
      if (total === null || rhs === null) return null;
      total = op === '+' ? total + rhs : total - rhs;
    }
  }

  private product(): number | null {
    let total = this.unary();
    for (;;) {
      this.ws();
      const op = this.s.charAt(this.i);
      if (op !== '*' && op !== '/') return total;
      this.i += 1;
      const rhs = this.unary();
      if (total === null || rhs === null) return null;
      if (op === '/' && rhs === 0) return null;
      total = op === '*' ? total * rhs : total / rhs;
    }
  }

  private unary(): number | null {
    this.ws();
    const rest = this.s.slice(this.i);
    const num = /^[+-]?(?:\d+\.?\d*|\.\d+)/.exec(rest);
    if (num) {
      this.i += num[0].length;
      const unit = /^[a-zA-Z%]*/.exec(this.s.slice(this.i))?.[0] ?? '';
      if (unit !== '' && unit.toLowerCase() !== 'px') return null;
      this.i += unit.length;
      return Number(num[0]);
    }
    const fn = /^([a-zA-Z-]*)\(/.exec(rest);
    if (!fn) return null;
    const name = (fn[1] ?? '').toLowerCase();
    const open = this.i + fn[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let k = open; k < this.s.length; k++) {
      const c = this.s.charAt(k);
      if (c === '(') depth += 1;
      else if (c === ')') {
        depth -= 1;
        if (depth === 0) {
          close = k;
          break;
        }
      }
    }
    if (close < 0) return null;
    const inner = this.s.slice(open + 1, close);
    this.i = close + 1;
    const args = splitTop(inner, ',');
    switch (name) {
      case '':
      case 'calc':
        return evalLength(inner, this.vars, this.depth + 1);
      case 'env':
        // Safe-area insets are 0 on a device without a notch; tests state that assumption.
        return 0;
      case 'var': {
        const varName = (args[0] ?? '').trim();
        const found = this.vars(varName);
        if (found !== null) return evalLength(found, this.vars, this.depth + 1);
        return args.length > 1 ? evalLength(args.slice(1).join(','), this.vars, this.depth + 1) : null;
      }
      case 'min':
      case 'max': {
        const nums = args.map((a) => evalLength(a, this.vars, this.depth + 1));
        if (nums.some((n) => n === null)) return null;
        const list = nums as number[];
        return name === 'min' ? Math.min(...list) : Math.max(...list);
      }
      default:
        return null;
    }
  }
}

/** Length in px, or null for units and functions this model does not know. env() counts as 0. */
export function evalLength(value: string, vars: (name: string) => string | null, depth = 0): number | null {
  if (depth > 8) return null;
  const parser = new LengthParser(value, vars, depth);
  const n = parser.sum();
  return n !== null && parser.done() ? n : null;
}

/** Resolve a property to px for an element chain; null when unset or not computable. */
export function resolvePx(rules: Rule[], chain: Node[], env: Env, prop: string): number | null {
  const r = resolveProperty(rules, chain, env, prop);
  if (r.value === null) return null;
  return evalLength(r.value, (name) => customProperty(rules, chain, env, name));
}
