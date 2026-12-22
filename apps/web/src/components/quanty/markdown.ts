/**
 * Safe, allowlisted markdown for Quanty replies. Pure: returns a token tree that the drawer renders
 * as React text nodes. Nothing here produces HTML, and raw HTML in a reply stays literal text.
 *
 * Blocks: paragraph, heading (#, ##, ###), bullet list, numbered list, horizontal rule, fenced code.
 * Inline: strong (**x** or __x__), em (*x* or _x_), inline code (`x`), links [label](https://… | mailto:…).
 * Link targets are validated on the raw source, before any character is removed, and fail closed.
 * Work is bounded: input is capped, closing markers are searched in a fixed window, nesting is capped.
 */

export type QuantyInline =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; children: QuantyInline[] }
  | { kind: 'em'; children: QuantyInline[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; href: string; children: QuantyInline[] };

export type QuantyBlock =
  | { kind: 'p'; children: QuantyInline[] }
  | { kind: 'h'; level: 3 | 4; children: QuantyInline[] }
  | { kind: 'ul'; items: QuantyInline[][] }
  | { kind: 'ol'; start: number; items: QuantyInline[][] }
  | { kind: 'hr' }
  | { kind: 'pre'; text: string };

/** Replies longer than this render the rest as one plain paragraph. */
export const MAX_MARKDOWN_CHARS = 12_000;
/** How far ahead a closing marker is searched for. Keeps unterminated markers linear. */
const CLOSE_WINDOW = 400;
const MAX_DEPTH = 3;
const MAX_LABEL = 300;
const MAX_HREF = 2048;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Remove control characters from text that is about to be displayed. Tabs become spaces. */
function clean(text: string): string {
  return text.replace(/\t/g, ' ').replace(CONTROL, '');
}

const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const PATH_CHARS = /^[A-Za-z0-9\-._~!$&'()*+,;=:@%/?#[\]]*$/;
const MAIL_LOCAL = /^[A-Za-z0-9._%+-]{1,64}$/;

function validHost(host: string): boolean {
  if (!host || host.length > 253 || host.startsWith('.') || host.endsWith('.')) return false;
  const labels = host.split('.');
  return labels.length >= 2 && labels.every((label) => HOST_LABEL.test(label));
}

/**
 * Returns a normalized href for `https:` and `mailto:` targets, or null. The raw target is checked
 * first: any control character, whitespace, backslash, quote, angle bracket or non-ASCII character
 * rejects it. Userinfo (`user@host`), bad ports and malformed hosts are rejected too.
 */
export function safeQuantyHref(raw: string): string | null {
  if (!raw || raw.length > MAX_HREF) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) return null;
    const ch = raw[i];
    if (ch === '\\' || ch === '"' || ch === '<' || ch === '>' || ch === '`' || ch === '{' || ch === '}' || ch === '|' || ch === '^') return null;
  }
  const lower = raw.toLowerCase();
  if (lower.startsWith('https://')) {
    const rest = raw.slice('https://'.length);
    const end = rest.search(/[/?#]/);
    const authority = end === -1 ? rest : rest.slice(0, end);
    const tail = end === -1 ? '' : rest.slice(end);
    if (!authority || authority.includes('@')) return null;
    let host = authority;
    const colon = authority.lastIndexOf(':');
    if (colon !== -1) {
      const port = authority.slice(colon + 1);
      if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
      host = authority.slice(0, colon);
    }
    if (!validHost(host) || !PATH_CHARS.test(tail)) return null;
    return `https://${host.toLowerCase()}${colon !== -1 ? authority.slice(colon) : ''}${tail}`;
  }
  if (lower.startsWith('mailto:')) {
    const address = raw.slice('mailto:'.length);
    const at = address.indexOf('@');
    if (at <= 0 || at !== address.lastIndexOf('@')) return null;
    const local = address.slice(0, at);
    const domain = address.slice(at + 1);
    if (!MAIL_LOCAL.test(local) || !validHost(domain)) return null;
    return `mailto:${local}@${domain.toLowerCase()}`;
  }
  return null;
}

function pushText(out: QuantyInline[], text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === 'text') last.text += text;
  else out.push({ kind: 'text', text });
}

/** Finds `marker` in `src` starting at `from`, within the search window. -1 when absent. */
function findClose(src: string, marker: string, from: number): number {
  const limit = Math.min(src.length, from + CLOSE_WINDOW);
  const at = src.indexOf(marker, from);
  return at !== -1 && at + marker.length <= limit ? at : -1;
}

function parseInlineRaw(src: string, depth: number): QuantyInline[] {
  const out: QuantyInline[] = [];
  let i = 0;
  let plainStart = 0;
  const flush = (to: number) => pushText(out, clean(src.slice(plainStart, to)));

  while (i < src.length) {
    const ch = src[i];
    if (ch === '`') {
      const close = findClose(src, '`', i + 1);
      if (close > i + 1) {
        flush(i);
        out.push({ kind: 'code', text: clean(src.slice(i + 1, close)) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    } else if ((ch === '*' || ch === '_') && depth < MAX_DEPTH) {
      const double = src[i + 1] === ch;
      const marker = double ? ch + ch : ch;
      const start = i + marker.length;
      const next = src[start];
      // An opening marker must be followed by non-space text; `_` inside a word is literal.
      const wordUnderscore = ch === '_' && i > 0 && /[A-Za-z0-9]/.test(src[i - 1] ?? '');
      if (next !== undefined && next !== ' ' && next !== ch && !wordUnderscore) {
        let close = findClose(src, marker, start);
        // In a run like `***` the double marker closes on its last two characters, so an inner
        // single marker can close first (`**very *important***`). Bounded by the search window.
        if (double && close !== -1) {
          const limit = Math.min(src.length, start + CLOSE_WINDOW);
          while (close + 2 < limit && src[close + 2] === ch) close += 1;
        }
        if (close > start && src[close - 1] !== ' ') {
          flush(i);
          const children = parseInlineRaw(src.slice(start, close), depth + 1);
          out.push(double ? { kind: 'strong', children } : { kind: 'em', children });
          i = close + marker.length;
          plainStart = i;
          continue;
        }
      }
    } else if (ch === '[' && depth < MAX_DEPTH) {
      const labelEnd = src.indexOf(']', i + 1);
      if (labelEnd > i + 1 && labelEnd - i <= MAX_LABEL && src[labelEnd + 1] === '(') {
        const hrefEnd = src.indexOf(')', labelEnd + 2);
        if (hrefEnd !== -1 && hrefEnd - labelEnd <= MAX_HREF + 2) {
          // Validate the raw target before anything is cleaned, so stripped characters cannot hide.
          const href = safeQuantyHref(src.slice(labelEnd + 2, hrefEnd));
          if (href) {
            flush(i);
            out.push({ kind: 'link', href, children: parseInlineRaw(src.slice(i + 1, labelEnd), depth + 1) });
            i = hrefEnd + 1;
            plainStart = i;
            continue;
          }
          // Unsafe target: render the whole construct as literal text.
          i = hrefEnd + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  flush(src.length);
  return out;
}

export function parseQuantyInline(src: string): QuantyInline[] {
  return parseInlineRaw(src, 0);
}

const BULLET = /^\s{0,3}[-*+\u2022]\s+(.*)$/;
const ORDERED = /^\s{0,3}(\d{1,3})[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}(#{1,3})\s+(.+?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const FENCE = /^\s{0,3}```/;

export function parseQuantyMarkdown(text: string): QuantyBlock[] {
  const capped = text.length > MAX_MARKDOWN_CHARS ? text.slice(0, MAX_MARKDOWN_CHARS) : text;
  const overflow = text.length > MAX_MARKDOWN_CHARS ? text.slice(MAX_MARKDOWN_CHARS) : '';
  const lines = capped.replace(/\r\n?/g, '\n').split('\n');
  const blocks: QuantyBlock[] = [];
  let para: string[] = [];
  let list: { kind: 'ul' | 'ol'; start: number; items: string[] } | null = null;

  const flushPara = () => {
    if (para.length) blocks.push({ kind: 'p', children: parseQuantyInline(para.join(' ')) });
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map((item) => parseQuantyInline(item));
    blocks.push(list.kind === 'ul' ? { kind: 'ul', items } : { kind: 'ol', start: list.start, items });
    list = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (FENCE.test(line)) {
      flushPara();
      flushList();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !FENCE.test(lines[index] ?? '')) {
        body.push(lines[index] ?? '');
        index += 1;
      }
      blocks.push({ kind: 'pre', text: clean(body.join('\n')) });
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flushPara();
      flushList();
      const hashes = heading[1] ?? '#';
      blocks.push({ kind: 'h', level: hashes.length === 3 ? 4 : 3, children: parseQuantyInline(heading[2] ?? '') });
      continue;
    }
    if (RULE.test(line)) {
      flushPara();
      flushList();
      blocks.push({ kind: 'hr' });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      flushPara();
      const kind = bullet ? 'ul' : 'ol';
      const content = (bullet ? bullet[1] : ordered?.[2]) ?? '';
      if (!list || list.kind !== kind) {
        flushList();
        list = { kind, start: ordered ? Math.max(1, Number(ordered[1] ?? '1')) : 1, items: [] };
      }
      list.items.push(content);
      continue;
    }
    const current: { kind: 'ul' | 'ol'; start: number; items: string[] } | null = list;
    if (current && /^\s{2,}\S/.test(line) && current.items.length) {
      // Indented continuation of the previous list item.
      const last = current.items.length - 1;
      current.items[last] = `${current.items[last] ?? ''} ${line.trim()}`;
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flushPara();
  flushList();
  if (overflow.trim()) blocks.push({ kind: 'p', children: [{ kind: 'text', text: clean(overflow) }] });
  return blocks;
}

function inlinePlain(nodes: readonly QuantyInline[]): string {
  return nodes.map((node) => {
    switch (node.kind) {
      case 'text':
      case 'code':
        return node.text;
      case 'link': {
        const label = inlinePlain(node.children);
        const target = node.href.startsWith('mailto:') ? node.href.slice('mailto:'.length) : node.href;
        return label === target ? label : `${label} (${target})`;
      }
      default:
        return inlinePlain(node.children);
    }
  }).join('');
}

/** Plain text for Copy and screen-reader announcements: markers removed, list structure kept. */
export function quantyPlainText(blocks: readonly QuantyBlock[]): string {
  return blocks.map((block) => {
    switch (block.kind) {
      case 'p':
      case 'h':
        return inlinePlain(block.children);
      case 'ul':
        return block.items.map((item) => `\u2022 ${inlinePlain(item)}`).join('\n');
      case 'ol':
        return block.items.map((item, i) => `${block.start + i}. ${inlinePlain(item)}`).join('\n');
      case 'hr':
        return '';
      case 'pre':
        return block.text;
    }
  }).filter(Boolean).join('\n\n');
}
