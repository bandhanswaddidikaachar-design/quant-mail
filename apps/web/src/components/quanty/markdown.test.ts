import { describe, expect, it } from 'vitest';
import {
  MAX_MARKDOWN_CHARS,
  parseQuantyInline,
  parseQuantyMarkdown,
  quantyPlainText,
  safeQuantyHref,
  type QuantyBlock,
  type QuantyInline,
} from './markdown';

function only<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  const first = items[0];
  if (first === undefined) throw new Error('expected one item');
  return first;
}

function paragraph(block: QuantyBlock | undefined): QuantyInline[] {
  if (!block || block.kind !== 'p') throw new Error(`expected a paragraph, got ${block?.kind}`);
  return block.children;
}

function kinds(nodes: readonly QuantyInline[]): string[] {
  return nodes.map((node) => node.kind);
}

/** Every string reachable in the tree, for "this never appears anywhere" assertions. */
function allStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(allStrings);
  return [];
}

describe('safeQuantyHref', () => {
  it.each([
    ['https://example.com', 'https://example.com'],
    ['https://Example.COM/a/b?q=1#x', 'https://example.com/a/b?q=1#x'],
    ['https://mail.example.co.uk:8443/path', 'https://mail.example.co.uk:8443/path'],
    ['HTTPS://example.com', 'https://example.com'],
    ['mailto:alex@example.com', 'mailto:alex@example.com'],
  ])('accepts %s', (raw, expected) => {
    expect(safeQuantyHref(raw)).toBe(expected);
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'vbscript:msgbox',
    'file:///etc/passwd',
    'http://example.com',
    '//example.com',
    'https://',
    'https://user:pass@example.com',
    'https://example.com@evil.test',
    'https://exam\u0000ple.com',
    'https://example.com/\u0007',
    'https://example.com\\@evil.test',
    'https://example.com/a b',
    'https://ex\u0430mple.com',
    'https://localhost',
    'https://-bad.example.com',
    'https://example.com:0',
    'https://example.com:99999',
    'https://example.com:80a',
    'https://example.com/"onmouseover=x',
    'https://example.com/<script>',
    'mailto:',
    'mailto:@example.com',
    'mailto:a@b@example.com',
    'mailto:a\\b@example.com',
    'mailto:a@example.com?bcc=x@evil.test',
    'mailto:<a@example.com>',
    `https://example.com/${'a'.repeat(3000)}`,
  ])('rejects %j', (raw) => {
    expect(safeQuantyHref(raw)).toBeNull();
  });
});

describe('parseQuantyMarkdown blocks', () => {
  it('keeps the Wave 62 paragraph and bullet behavior', () => {
    const blocks = parseQuantyMarkdown('Hello there\nsecond line\n\n- one\n* two\n\u2022 three');
    expect(blocks.map((b) => b.kind)).toEqual(['p', 'ul']);
    expect(quantyPlainText(blocks)).toBe('Hello there second line\n\n\u2022 one\n\u2022 two\n\u2022 three');
  });

  it('parses headings, numbered lists, rules and fenced code', () => {
    const blocks = parseQuantyMarkdown('## What is in the email\n3. first\n4) second\n---\n```\n<b>raw</b>\n```');
    expect(blocks.map((b) => b.kind)).toEqual(['h', 'ol', 'hr', 'pre']);
    const [heading, ordered, , pre] = blocks;
    expect(heading).toMatchObject({ kind: 'h', level: 3 });
    expect(ordered).toMatchObject({ kind: 'ol', start: 3 });
    expect(pre).toEqual({ kind: 'pre', text: '<b>raw</b>' });
  });

  it('folds an indented continuation line into the previous list item', () => {
    const blocks = parseQuantyMarkdown('- Responding to Alex\n  you already have a draft');
    const list = only(blocks);
    if (list.kind !== 'ul') throw new Error('expected ul');
    expect(list.items).toHaveLength(1);
    expect(quantyPlainText(blocks)).toBe('\u2022 Responding to Alex you already have a draft');
  });

  it('treats an unterminated fence as code to the end, never as markup', () => {
    const blocks = parseQuantyMarkdown('```\n**not bold**\n[x](https://example.com)');
    expect(only(blocks)).toEqual({ kind: 'pre', text: '**not bold**\n[x](https://example.com)' });
  });
});

describe('parseQuantyInline', () => {
  it('parses strong, em, code and safe links', () => {
    const nodes = parseQuantyInline('**Bottom line:** it is _low_ urgency, see `OTP` or [docs](https://example.com/x).');
    expect(kinds(nodes)).toEqual(['strong', 'text', 'em', 'text', 'code', 'text', 'link', 'text']);
    const link = nodes[6];
    expect(link).toMatchObject({ kind: 'link', href: 'https://example.com/x' });
  });

  it('nests emphasis inside strong and inside link labels', () => {
    const nodes = parseQuantyInline('**very *important*** and [**bold** link](mailto:a@example.com)');
    const strong = nodes[0];
    if (!strong || strong.kind !== 'strong') throw new Error('expected strong');
    expect(kinds(strong.children)).toEqual(['text', 'em']);
    const link = nodes[2];
    if (!link || link.kind !== 'link') throw new Error('expected link');
    expect(kinds(link.children)).toEqual(['strong', 'text']);
  });

  it('leaves snake_case words and spaced asterisks literal', () => {
    expect(parseQuantyInline('use snake_case_name and 2 * 3 * 4')).toEqual([
      { kind: 'text', text: 'use snake_case_name and 2 * 3 * 4' },
    ]);
  });

  it.each([
    '[click](javascript:alert(1))',
    '[click](https://exam\u0000ple.com)',
    '[click](mailto:a\\b@example.com)',
    '[click](data:text/html,x)',
    '[click](//evil.test)',
  ])('renders an unsafe link %j as literal text with no link node', (src) => {
    const nodes = parseQuantyInline(src);
    expect(nodes.some((n) => n.kind === 'link')).toBe(false);
    expect(nodes.every((n) => n.kind === 'text')).toBe(true);
  });

  it('keeps raw HTML and entities as literal text', () => {
    const src = '<img src=x onerror=alert(1)> <script>alert(1)</script> &lt;b&gt; <a href="javascript:x">y</a>';
    expect(parseQuantyInline(src)).toEqual([{ kind: 'text', text: src }]);
  });

  it('strips control characters from displayed text only', () => {
    const nodes = parseQuantyInline('a\u0000b\u0007c `d\u0000e`');
    expect(allStrings(nodes).join('')).not.toMatch(/[\u0000\u0007]/);
    expect(nodes[0]).toEqual({ kind: 'text', text: 'abc ' });
    expect(nodes[1]).toEqual({ kind: 'code', text: 'de' });
  });

  it('leaves unterminated markers literal', () => {
    for (const src of ['**bold', '*em', '`code', '[x](', '[x](https://example.com', '__x']) {
      expect(quantyPlainText([{ kind: 'p', children: parseQuantyInline(src) }])).toBe(src);
    }
  });
});

describe('bounded work on hostile input', () => {
  it.each([
    ['*', 20_000],
    ['**a ', 5_000],
    ['[', 20_000],
    ['[a](', 5_000],
    ['`', 20_000],
    ['_x', 10_000],
    ['[x](javascript:', 3_000],
  ])('%j repeated %i times finishes fast and keeps all text', (unit, times) => {
    const src = unit.repeat(times);
    const started = performance.now();
    const blocks = parseQuantyMarkdown(src);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(500);
    expect(blocks.length).toBeGreaterThan(0);
  });

  it('caps very long replies and still shows the overflow as plain text', () => {
    const src = `${'word '.repeat(MAX_MARKDOWN_CHARS / 5)}**tail**`;
    const blocks = parseQuantyMarkdown(src);
    const last = blocks[blocks.length - 1];
    expect(paragraph(last)).toEqual([{ kind: 'text', text: '**tail**' }]);
  });
});

describe('quantyPlainText', () => {
  it('drops markers and spells out link targets for Copy', () => {
    const blocks = parseQuantyMarkdown('### Urgent\n**Nothing.** See [docs](https://example.com) or [a@example.com](mailto:a@example.com).\n1. one\n2. two');
    expect(quantyPlainText(blocks)).toBe(
      'Urgent\n\nNothing. See docs (https://example.com) or a@example.com.\n\n1. one\n2. two',
    );
  });
});
