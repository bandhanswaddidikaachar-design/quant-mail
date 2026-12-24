/**
 * Display-only clean-up for mail list previews (mirrors apps/web/src/lib/snippet-links.ts).
 * A preview is the first characters of a message body, so a link in it often shows its whole query
 * string or fragment (tracking ids, magic-link tokens, one-time codes). `previewWithoutLinkQueries`
 * drops the query and fragment from http(s) links in that text.
 *
 * Only what a list draws changes. The stored snippet, the open message, search matching and the
 * links themselves are untouched, so call it at the render site, before any truncation (a cut in the
 * middle of a token would otherwise leave part of it visible).
 *
 * Single linear scan with no regular expressions, so long or hostile text cannot cause backtracking.
 * Pure: no React Native imports.
 */

const TRAILING_PUNCTUATION = '.,;:!?)]}\'"\u2019\u201d\u2026';

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** Characters that end a link token: whitespace and the delimiters mail clients wrap links in. */
function endsLink(char: string): boolean {
  return char === '<' || char === '>' || char === '"' || char === '`' || char.trim() === '';
}

/** A link token with trailing sentence punctuation kept: "a?x=1)." becomes "a)." */
function cutLink(token: string): string {
  let end = token.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(token.charAt(end - 1))) end -= 1;
  const body = token.slice(0, end);
  const tail = token.slice(end);

  const query = body.indexOf('?');
  const fragment = body.indexOf('#');
  const cut = query === -1 ? fragment : fragment === -1 ? query : Math.min(query, fragment);
  // No query or fragment, or a link with no address in front of it ("https://?x=1"): nothing to keep.
  if (cut <= 0) return token;
  return body.slice(0, cut) + tail;
}

/**
 * Removes the query string and fragment from every http(s) link in `text`. Text outside links,
 * link host and path, punctuation after a link, and non-http(s) schemes are returned as they were.
 */
export function previewWithoutLinkQueries(text: string): string {
  if (!text || !text.includes('://')) return text;

  let out = '';
  let copied = 0;
  let from = 0;
  for (;;) {
    const marker = text.indexOf('://', from);
    if (marker === -1) break;
    from = marker + 3;

    let schemeStart = marker;
    while (schemeStart > 0 && isAsciiLetter(text.charCodeAt(schemeStart - 1))) schemeStart -= 1;
    const scheme = text.slice(schemeStart, marker).toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') continue;

    let end = from;
    while (end < text.length && !endsLink(text.charAt(end))) end += 1;
    if (end === from) continue;

    const token = text.slice(from, end);
    const cleaned = cutLink(token);
    if (cleaned === token) {
      from = end;
      continue;
    }
    out += text.slice(copied, from) + cleaned;
    copied = end;
    from = end;
  }
  return copied === 0 ? text : out + text.slice(copied);
}
