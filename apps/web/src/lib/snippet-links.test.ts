import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { previewWithoutLinkQueries } from './snippet-links';

describe('previewWithoutLinkQueries', () => {
  it.each<[string, string, string]>([
    ['query string', 'Open https://example.com/a/b?x=1&y=2 now', 'Open https://example.com/a/b now'],
    ['fragment', 'See https://example.com/page#section-2 here', 'See https://example.com/page here'],
    ['query and fragment', 'https://example.com/p?x=1#top', 'https://example.com/p'],
    ['fragment before a question mark', 'https://example.com/p#a?b', 'https://example.com/p'],
    ['query right after the host', 'Go to https://example.com?x=1 today', 'Go to https://example.com today'],
    ['http scheme', 'http://example.org/x?y=1', 'http://example.org/x'],
    ['upper-case scheme', 'HTTPS://EXAMPLE.COM/X?Y=1', 'HTTPS://EXAMPLE.COM/X'],
    ['two links', 'a https://example.com/1?x=1 b https://example.net/2?y=2 c', 'a https://example.com/1 b https://example.net/2 c'],
    ['sentence period after the link', 'Visit https://example.com/a?x=1.', 'Visit https://example.com/a.'],
    ['closing parenthesis and period', '(see https://example.com/a?x=1).', '(see https://example.com/a).'],
    ['comma after the link', 'https://example.com/a?x=1, then', 'https://example.com/a, then'],
    ['preview cut with an ellipsis', 'https://example.com/a?token=abc\u2026', 'https://example.com/a\u2026'],
    ['angle-bracket link', 'Link <https://example.com/a?x=1> end', 'Link <https://example.com/a> end'],
    ['quoted link', 'href="https://example.com/a?x=1" end', 'href="https://example.com/a" end'],
    ['link on a new line', 'Hi\nhttps://example.com/a?x=1\nBye', 'Hi\nhttps://example.com/a\nBye'],
  ])('%s', (_name, input, expected) => {
    expect(previewWithoutLinkQueries(input)).toBe(expected);
  });

  it.each<[string, string]>([
    ['plain text', 'Lunch at noon? Table #4 is booked.'],
    ['question mark and hash outside a link', 'Is this ok? Ticket #123'],
    ['link with host and path only', 'Docs at https://example.com/docs/start'],
    ['link with a port and path', 'https://example.com:8080/a/b'],
    ['link with a trailing slash', 'https://example.com/'],
    ['bare question mark closing a link', 'Did you open https://example.com/a?'],
    ['mailto', 'Write to mailto:a@example.com?subject=Hi'],
    ['ftp', 'ftp://example.com/file?x=1'],
    ['scheme with no address', 'https://'],
    ['no address before the query', 'https://?x=1'],
    ['scheme glued to a word', 'xhttps://example.com/a?x=1'],
    ['empty text', ''],
  ])('leaves %s unchanged', (_name, input) => {
    expect(previewWithoutLinkQueries(input)).toBe(input);
  });

  it('keeps the text around a link and every other link part byte for byte', () => {
    const text = 'Caf\u00e9 \u2713 order: https://user@example.com:8443/a%20b/c.html?x=1#f \u2014 thanks!';
    expect(previewWithoutLinkQueries(text)).toBe('Caf\u00e9 \u2713 order: https://user@example.com:8443/a%20b/c.html \u2014 thanks!');
  });

  it('is idempotent', () => {
    const once = previewWithoutLinkQueries('x https://example.com/a?x=1#y z');
    expect(previewWithoutLinkQueries(once)).toBe(once);
  });

  it('stays linear on long hostile input', () => {
    const text = `${'https://'.repeat(5000)}${'?'.repeat(20000)} ${'a://'.repeat(5000)}`;
    const start = Date.now();
    previewWithoutLinkQueries(text);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('mail list wiring', () => {
  const list = readFileSync(new URL('../components/MailList.tsx', import.meta.url), 'utf8');

  it('cleans only the row preview, and keeps the empty fallback', () => {
    expect(list).toContain("import { previewWithoutLinkQueries } from '@/lib/snippet-links';");
    expect(list).toContain(
      "<p className=\"thread-snippet\">{previewWithoutLinkQueries(thread.snippet) || 'No preview available.'}</p>",
    );
    // Search, sorting and the reader read the raw snippet or the message body, never the cleaned one.
    expect(list.match(/previewWithoutLinkQueries\(/g)).toHaveLength(1);
  });

  it('leaves the suite search result line alone, so its query highlighting still matches the raw text', () => {
    const search = readFileSync(new URL('../components/shell/SuiteSearch.tsx', import.meta.url), 'utf8');
    expect(search).not.toContain('previewWithoutLinkQueries');
  });
});
