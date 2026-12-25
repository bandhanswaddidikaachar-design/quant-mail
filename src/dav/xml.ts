/**
 * Minimal namespace-aware XML reader and writer helpers for WebDAV request bodies.
 *
 * Only what PROPFIND, PROPPATCH and REPORT bodies need: elements, attributes, text, CDATA.
 * DOCTYPE and entity declarations are refused (no XXE, no entity expansion). Size, depth and
 * element-count limits bound the work for hostile input.
 */

export const DAV_NS = 'DAV:';
export const CALDAV_NS = 'urn:ietf:params:xml:ns:caldav';
export const CARDDAV_NS = 'urn:ietf:params:xml:ns:carddav';
export const CS_NS = 'http://calendarserver.org/ns/';
export const APPLE_NS = 'http://apple.com/ns/ical/';

export interface XmlElement {
  ns: string;
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlError';
  }
}

const MAX_DEPTH = 64;
const MAX_ELEMENTS = 20_000;
const NAME_RE = /^[A-Za-z_][\w.\-]*(?::[A-Za-z_][\w.\-]*)?$/;
const ATTR_RE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);?/g, (m, body: string) => {
    if (!m.endsWith(';')) throw new XmlError('Malformed entity reference');
    switch (body) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const code = body.startsWith('#x') ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) throw new XmlError('Invalid character reference');
        return String.fromCodePoint(code);
      }
    }
  });
}

function checkNoStrayEntities(s: string): void {
  // Any '&' not starting one of the five predefined entities or a char ref is a reference to an undeclared entity.
  if (/&(?!(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);)/.test(s)) throw new XmlError('Undeclared entity reference');
}

interface Frame {
  el: XmlElement;
  qname: string;
  scope: Map<string, string>;
}

/** Parses one XML document and returns its root element. Throws XmlError on malformed input. */
export function parseXml(input: string): XmlElement {
  let i = 0;
  const n = input.length;
  const stack: Frame[] = [];
  let root: XmlElement | null = null;
  let count = 0;

  const resolve = (qname: string, scope: Map<string, string>, isAttr: boolean): { ns: string; local: string } => {
    const idx = qname.indexOf(':');
    if (idx < 0) return { ns: isAttr ? '' : (scope.get('') ?? ''), local: qname };
    const prefix = qname.slice(0, idx);
    const ns = scope.get(prefix);
    if (ns === undefined) throw new XmlError(`Unbound namespace prefix: ${prefix}`);
    return { ns, local: qname.slice(idx + 1) };
  };

  const appendText = (raw: string, decoded: boolean): void => {
    const top = stack[stack.length - 1];
    if (!top) {
      if (raw.trim() !== '') throw new XmlError('Text outside the root element');
      return;
    }
    if (!decoded) checkNoStrayEntities(raw);
    top.el.text += decoded ? raw : decodeEntities(raw);
  };

  while (i < n) {
    const lt = input.indexOf('<', i);
    if (lt < 0) {
      appendText(input.slice(i), false);
      break;
    }
    if (lt > i) appendText(input.slice(i, lt), false);
    if (input.startsWith('<?', lt)) {
      const end = input.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlError('Unterminated processing instruction');
      i = end + 2;
      continue;
    }
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlError('Unterminated comment');
      i = end + 3;
      continue;
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      if (end < 0) throw new XmlError('Unterminated CDATA section');
      appendText(input.slice(lt + 9, end), true);
      i = end + 3;
      continue;
    }
    if (input.startsWith('<!', lt)) throw new XmlError('DOCTYPE and declarations are not allowed');
    const gt = input.indexOf('>', lt + 1);
    if (gt < 0) throw new XmlError('Unterminated tag');
    // Attribute values may not contain '>' unescaped in our subset; a quote count check keeps it honest.
    const tag = input.slice(lt + 1, gt);
    i = gt + 1;
    if (tag.startsWith('/')) {
      const qname = tag.slice(1).trim();
      const top = stack.pop();
      if (!top || top.qname !== qname) throw new XmlError(`Mismatched end tag: ${qname}`);
      continue;
    }
    const selfClosing = tag.endsWith('/');
    const body = selfClosing ? tag.slice(0, -1) : tag;
    const m = /^([^\s/>]+)([\s\S]*)$/.exec(body);
    if (!m || !m[1] || !NAME_RE.test(m[1])) throw new XmlError('Invalid element name');
    const qname = m[1];
    const rest = m[2] ?? '';
    if ((rest.match(/["']/g)?.length ?? 0) % 2 !== 0 && !/=\s*(["'])[^"']*\1/.test(rest)) {
      throw new XmlError('Malformed attributes');
    }
    if (stack.length >= MAX_DEPTH) throw new XmlError('XML nested too deeply');
    if (++count > MAX_ELEMENTS) throw new XmlError('XML has too many elements');
    if (root && stack.length === 0) throw new XmlError('Multiple root elements');
    const parentScope = stack[stack.length - 1]?.scope ?? new Map<string, string>([['xml', 'http://www.w3.org/XML/1998/namespace']]);
    const scope = new Map(parentScope);
    const rawAttrs: Array<[string, string]> = [];
    ATTR_RE.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = ATTR_RE.exec(rest)) !== null) {
      const key = am[1] ?? '';
      const raw = am[2] ?? am[3] ?? '';
      checkNoStrayEntities(raw);
      const value = decodeEntities(raw);
      if (key === 'xmlns') scope.set('', value);
      else if (key.startsWith('xmlns:')) scope.set(key.slice(6), value);
      else rawAttrs.push([key, value]);
    }
    const { ns, local } = resolve(qname, scope, false);
    const attrs: Record<string, string> = {};
    for (const [k, v] of rawAttrs) attrs[resolve(k, scope, true).local] = v;
    const el: XmlElement = { ns, name: local, attrs, children: [], text: '' };
    const parent = stack[stack.length - 1];
    if (parent) parent.el.children.push(el);
    else root = el;
    if (!selfClosing) stack.push({ el, qname, scope });
  }
  if (stack.length > 0) throw new XmlError('Unclosed element');
  if (!root) throw new XmlError('Empty XML document');
  return root;
}

export function child(el: XmlElement | undefined, ns: string, name: string): XmlElement | undefined {
  return el?.children.find((c) => c.ns === ns && c.name === name);
}

export function childrenOf(el: XmlElement | undefined, ns: string, name: string): XmlElement[] {
  return el ? el.children.filter((c) => c.ns === ns && c.name === name) : [];
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}
