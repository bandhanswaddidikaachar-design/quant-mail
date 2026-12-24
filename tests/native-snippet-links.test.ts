import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { previewWithoutLinkQueries } from '../apps/mobile/src/lib/snippet-links.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const card = read('../apps/mobile/src/components/ThreadCard.tsx');
const search = read('../apps/mobile/src/screens/SearchScreen.tsx');
const lib = read('../apps/mobile/src/lib/snippet-links.ts');

const TOKEN_URL = 'https://mobilenext.ai/login/magic-link/verify?token=eyJhbGciOiJIUzI1NiJ9.SECRET';

describe('previewWithoutLinkQueries (mobile)', () => {
  it.each<[string, string, string]>([
    ['magic-link token', `Sign in: ${TOKEN_URL} to continue`, 'Sign in: https://mobilenext.ai/login/magic-link/verify to continue'],
    ['fragment', 'See https://example.com/page#section-2 here', 'See https://example.com/page here'],
    ['query and fragment', 'https://example.com/p?x=1#top', 'https://example.com/p'],
    ['query right after the host', 'Go to https://example.com?x=1 today', 'Go to https://example.com today'],
    ['two links', 'a https://example.com/1?x=1 b http://example.net/2?y=2 c', 'a https://example.com/1 b http://example.net/2 c'],
    ['sentence period', 'Visit https://example.com/a?x=1.', 'Visit https://example.com/a.'],
    ['closing paren and period', '(see https://example.com/a?x=1).', '(see https://example.com/a).'],
    ['angle brackets', 'Link <https://example.com/a?x=1> end', 'Link <https://example.com/a> end'],
    ['upper-case scheme', 'HTTPS://EXAMPLE.COM/X?Y=1', 'HTTPS://EXAMPLE.COM/X'],
    ['ellipsis-cut preview', 'https://example.com/a?token=abc\u2026', 'https://example.com/a\u2026'],
  ])('strips %s', (_name, input, expected) => {
    expect(previewWithoutLinkQueries(input)).toBe(expected);
  });

  it.each<[string, string]>([
    ['plain text', 'Lunch at noon? Table #4 is booked.'],
    ['link with host and path only', 'Docs at https://example.com/docs/start'],
    ['mailto', 'Write to mailto:a@example.com?subject=Hi'],
    ['ftp', 'ftp://example.com/file?x=1'],
    ['no address before the query', 'https://?x=1'],
    ['scheme glued to a word', 'xhttps://example.com/a?x=1'],
    ['empty', ''],
  ])('leaves %s unchanged', (_name, input) => {
    expect(previewWithoutLinkQueries(input)).toBe(input);
  });

  it('handles very long hostile input in linear time without leaking the token', () => {
    const hostile = `${'https://a.b/?'.repeat(5000)}${'x'.repeat(100_000)}`;
    const started = Date.now();
    const out = previewWithoutLinkQueries(hostile);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out).not.toContain('?x');
  });

  it('is pure: no React Native import and no regular expressions', () => {
    expect(lib).not.toMatch(/from ['"]react-native['"]/);
    expect(lib).not.toMatch(/\bRegExp\b|\.(match|replace|test)\(/);
  });
});

describe('mobile list previews strip link queries before truncating', () => {
  const body = card.slice(card.indexOf('function snippetPreview('), card.indexOf('interface ThreadRowLabelInput'));

  it('snippetPreview cleans link queries before the 120-character cut', () => {
    expect(card).toContain("import { previewWithoutLinkQueries } from '../lib/snippet-links';");
    expect(body).toContain('previewWithoutLinkQueries(cleanPreviewText(snippet))');
    expect(body.indexOf('previewWithoutLinkQueries')).toBeLessThan(body.indexOf('MAX_PREVIEW_CHARS - 1'));
  });

  it('visible preview, draft row and spoken label all go through snippetPreview', () => {
    expect(card).toContain("snippetPreview(thread.snippet, 'No preview text')");
    expect(card).toContain("snippetPreview(snippet, 'No content yet')");
    expect(card).toContain("const snippet = snippetPreview(input.snippet, '');");
    // No other path feeds a raw thread snippet to a Text node or label.
    expect(card).not.toMatch(/\{thread\.snippet\}/);
  });

  it('Search results highlight the cleaned snippet, not the raw one', () => {
    expect(search).toContain("import { previewWithoutLinkQueries } from '../lib/snippet-links';");
    expect(search).toContain('text={previewWithoutLinkQueries(thread.snippet)}');
    expect(search).not.toContain('text={thread.snippet}');
  });

  it('unified search results and the legacy navigation lists clean the snippet at render', () => {
    const unified = read('../apps/mobile/src/components/UnifiedResults.tsx');
    const nav = read('../apps/mobile/src/navigation/index.tsx');
    const importLine = "import { previewWithoutLinkQueries } from '../lib/snippet-links';";
    expect(unified).toContain(importLine);
    expect(unified).toContain('{previewWithoutLinkQueries(mail.snippet)}');
    expect(unified).not.toContain('{mail.snippet}');
    expect(nav).toContain(importLine);
    expect(nav.split('{previewWithoutLinkQueries(item.snippet)}').length - 1).toBe(2);
    expect(nav).not.toContain('{item.snippet}');
  });

  it('the cleaned preview of a real token link no longer contains the token', () => {
    const cleaned = previewWithoutLinkQueries(`Hi, ${TOKEN_URL}`);
    expect(cleaned).not.toContain('token=');
    expect(cleaned).not.toContain('SECRET');
  });
});
