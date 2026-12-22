/**
 * Pure, linear-time safe markdown parser for Quanty assistant replies.
 * Emits structured tokens only: no HTML is produced, parsed, or entity-decoded.
 * Raw HTML in model text (<img>, <script>, <a href="javascript:...">) stays literal text.
 */

export type QuantyInlineNode =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; children: QuantyInlineNode[] }
  | { kind: 'emphasis'; children: QuantyInlineNode[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; href: string; children: QuantyInlineNode[] };

export type QuantyBlockNode =
  | { kind: 'paragraph'; children: QuantyInlineNode[] }
  | { kind: 'heading'; level: 1 | 2 | 3; children: QuantyInlineNode[] }
  | { kind: 'list'; ordered: boolean; start: number; items: QuantyInlineNode[][] }
  | { kind: 'code'; text: string };

const MAX_SOURCE_LENGTH = 20000;
const MAX_INLINE_DEPTH = 4;
const MAX_LINK_SCANS = 64;
const MAX_LINK_LABEL_LENGTH = 512;

/**
 * Returns a normalized, safe URL for assistant links, or null if the target is not
 * an allowlisted https:// or mailto: destination. Whitespace or control characters
 * anywhere in the target (e.g. "java\tscript:") are rejected outright.
 */
export function safeQuantyLink(raw: string): string | null {
  if (!raw || raw.length > 2048) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(raw)) return null;
  const lower = raw.toLowerCase();
  if (lower.startsWith('mailto:')) {
    const address = raw.slice(7).split('?')[0];
    if (!address || !/^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/.test(address)) return null;
    return `mailto:${raw.slice(7)}`;
  }
  if (!lower.startsWith('https://')) return null;
  // Parsed by hand on purpose: React Native's built-in URL getters can throw "not implemented",
  // so nothing here may depend on the URL class. Non-ASCII and backslashes are rejected, so the
  // caller must percent-encode; that also rules out lookalike and backslash-confusion hosts.
  if (/[\u0080-\uffff]/.test(raw)) return null;
  const rest = raw.slice(8);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const tail = end === -1 ? '/' : rest.slice(end);
  if (!authority || authority.includes('@')) return null;
  const colon = authority.indexOf(':');
  const host = (colon === -1 ? authority : authority.slice(0, colon)).toLowerCase();
  const port = colon === -1 ? '' : authority.slice(colon + 1);
  if (colon !== -1 && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) return null;
  if (host.length > 253) return null;
  if (!host.split('.').every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return `https://${host}${port ? `:${port}` : ''}${tail.startsWith('/') ? tail : `/${tail}`}`;
}

function isBoundarySpace(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '\n';
}

function stripLinks(nodes: QuantyInlineNode[]): QuantyInlineNode[] {
  const out: QuantyInlineNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'link') out.push(...stripLinks(node.children));
    else if (node.kind === 'strong' || node.kind === 'emphasis') {
      out.push({ kind: node.kind, children: stripLinks(node.children) });
    } else out.push(node);
  }
  return out;
}

function pushText(out: QuantyInlineNode[], text: string): void {
  // Control characters are kept in the source until link targets are validated, and removed here
  // so they never reach a rendered Text node.
  text = text.replace(/\u0000/g, '');
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === 'text') last.text += text;
  else out.push({ kind: 'text', text });
}

/** Shared work budget for one parse. Hostile input that forces repeated forward scans (each
 * opener searching to the end of the text) runs out of budget and falls back to literal text. */
interface ParseContext { budget: number }

function spend(ctx: ParseContext, amount: number): boolean {
  ctx.budget -= amount;
  return ctx.budget >= 0;
}

const PARSE_BUDGET = 60000;

function parseInline(src: string, depth: number, ctx: ParseContext): QuantyInlineNode[] {
  const out: QuantyInlineNode[] = [];
  const n = src.length;
  let i = 0;
  let linkScans = 0;
  let buf = '';

  const flush = () => {
    if (buf) {
      pushText(out, buf);
      buf = '';
    }
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '\\' && next !== undefined && /[\\`*\[\]()]/.test(next)) {
      buf += next;
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 0;
      while (i + run < n && src[i + run] === '`') run += 1;
      const fence = '`'.repeat(run);
      // The closer must be a backtick run of exactly the opener's length. At most 8 longer runs
      // are skipped, so one opener never scans without bound.
      let exact = src.indexOf(fence, i + run);
      for (let tries = 0; exact !== -1 && src[exact + run] === '`' && tries < 8; tries += 1) {
        exact = src.indexOf(fence, exact + run + 1);
      }
      if (!spend(ctx, (exact === -1 ? n : exact) - i)) {
        buf += src.slice(i);
        break;
      }
      if (exact !== -1 && src[exact + run] !== '`') {
        flush();
        out.push({ kind: 'code', text: src.slice(i + run, exact).replace(/\u0000/g, '').replace(/\s+/g, ' ').trim() });
        i = exact + run;
        continue;
      }
      buf += fence;
      i += run;
      continue;
    }
    if (ch === '*') {
      const strong = src[i + 1] === '*';
      const marker = strong ? '**' : '*';
      const openEnd = i + marker.length;
      const close = src.indexOf(marker, openEnd);
      if (!spend(ctx, (close === -1 ? n : close) - i)) {
        buf += src.slice(i);
        break;
      }
      const inner = close !== -1 ? src.slice(openEnd, close) : '';
      const valid = close > openEnd && inner.trim().length > 0 &&
        !(strong && src[close + 2] === '*') &&
        !isBoundarySpace(src[openEnd]) && !isBoundarySpace(src[close - 1]) &&
        depth < MAX_INLINE_DEPTH;
      if (valid) {
        flush();
        const children = parseInline(inner, depth + 1, ctx);
        out.push(strong ? { kind: 'strong', children } : { kind: 'emphasis', children });
        i = close + marker.length;
        continue;
      }
      buf += strong ? '**' : '*';
      i += marker.length;
      continue;
    }
    if (ch === '[') {
      linkScans += 1;
      if (linkScans > MAX_LINK_SCANS) {
        // Bounded work on hostile inputs like "[" * 10000: emit the remainder literally.
        buf += src.slice(i);
        break;
      }
      const closeBracket = src.indexOf(']', i + 1);
      if (!spend(ctx, (closeBracket === -1 ? n : closeBracket) - i)) {
        buf += src.slice(i);
        break;
      }
      if (closeBracket !== -1 && src[closeBracket + 1] === '(' && closeBracket - i - 1 <= MAX_LINK_LABEL_LENGTH) {
        const closeParen = src.indexOf(')', closeBracket + 2);
        if (!spend(ctx, (closeParen === -1 ? n : closeParen) - closeBracket)) {
          buf += src.slice(i);
          break;
        }
        if (closeParen !== -1) {
          const label = src.slice(i + 1, closeBracket);
          const href = safeQuantyLink(src.slice(closeBracket + 2, closeParen));
          if (href && label.trim() && depth < MAX_INLINE_DEPTH) {
            flush();
            out.push({ kind: 'link', href, children: stripLinks(parseInline(label, depth + 1, ctx)) });
            i = closeParen + 1;
            continue;
          }
          if (label.trim()) {
            // Unsafe or nested link target: keep the markdown spelling as plain text.
            buf += src.slice(i, closeParen + 1);
            i = closeParen + 1;
            continue;
          }
        }
      }
      buf += '[';
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  flush();
  return out;
}

const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const UL_RE = /^\s*[-*\u2022]\s+(.+)$/;
const OL_RE = /^\s*(\d{1,9})[.)]\s+(.+)$/;

/** Parses markdown-like assistant output into safe block tokens. Never throws. */
export function parseQuantyMarkdown(source: string): QuantyBlockNode[] {
  const text = String(source ?? '').slice(0, MAX_SOURCE_LENGTH).replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const blocks: QuantyBlockNode[] = [];
  const ctx: ParseContext = { budget: PARSE_BUDGET };
  let para: string[] = [];
  let list: { ordered: boolean; start: number; items: string[][] } | null = null;
  let fence: string[] | null = null;

  const flushPara = () => {
    if (para.length === 0) return;
    // Single newlines stay line breaks: Quanty replies often list one fact per line.
    blocks.push({ kind: 'paragraph', children: parseInline(para.join('\n'), 0, ctx) });
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    blocks.push({
      kind: 'list',
      ordered: list.ordered,
      start: list.start,
      items: list.items.map((item) => parseInline(item.join(' '), 0, ctx)),
    });
    list = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (fence) {
      if (/^```/.test(trimmed)) {
        blocks.push({ kind: 'code', text: fence.join('\n') });
        fence = null;
      } else {
        fence.push(rawLine.replace(/\u0000/g, '').replace(/\s+$/, ''));
      }
      continue;
    }
    if (/^```/.test(trimmed)) {
      flushPara();
      flushList();
      fence = [];
      continue;
    }
    if (!trimmed) {
      flushPara();
      flushList();
      continue;
    }
    const heading = HEADING_RE.exec(trimmed);
    if (heading) {
      flushPara();
      flushList();
      const level = Math.min(3, (heading[1] ?? '#').length) as 1 | 2 | 3;
      blocks.push({ kind: 'heading', level, children: parseInline((heading[2] ?? '').trim(), 0, ctx) });
      continue;
    }
    const ol = OL_RE.exec(rawLine);
    const ul = ol ? null : UL_RE.exec(rawLine);
    if (ol || ul) {
      flushPara();
      const ordered = Boolean(ol);
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, start: ol ? Math.max(1, Math.min(999999999, Number(ol[1]))) : 1, items: [] };
      }
      list.items.push([((ol ? ol[2] : ul?.[1]) ?? '').trim()]);
      continue;
    }
    if (list && /^\s+/.test(rawLine)) {
      // Indented continuation line of the previous list item.
      list.items[list.items.length - 1]?.push(trimmed);
      continue;
    }
    flushList();
    para.push(trimmed);
  }
  if (fence) blocks.push({ kind: 'code', text: fence.join('\n') });
  flushPara();
  flushList();
  return blocks;
}

function inlineToText(nodes: QuantyInlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') out += node.text;
    else if (node.kind === 'code') out += node.text;
    else if (node.kind === 'link') {
      const label = inlineToText(node.children);
      out += label && label !== node.href ? `${label} (${node.href})` : node.href;
    } else out += inlineToText(node.children);
  }
  return out;
}

/** Plain-text rendition of assistant markdown for clipboard copy (keeps URLs, drops markers). */
export function quantyMarkdownToPlainText(source: string): string {
  const blocks = parseQuantyMarkdown(source);
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'paragraph' || block.kind === 'heading') parts.push(inlineToText(block.children));
    else if (block.kind === 'code') parts.push(block.text);
    else {
      block.items.forEach((item, idx) => {
        parts.push(`${block.ordered ? `${block.start + idx}.` : '\u2022'} ${inlineToText(item)}`);
      });
    }
  }
  return parts.join('\n\n');
}
