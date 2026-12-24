import { composite, parseCssColor, readableLinkColor, readableTextColor, type Rgba } from './mail-contrast';

const MAX_TEXT_PARENTS = 3000;
const MAX_ANCESTORS = 40;
const MSO_HIDE_RE = /mso-hide\s*:\s*all/i;

/**
 * Backdrop colour behind an element, composited over white. Returns null when an ancestor paints
 * a background image (the real backdrop is then unknown, so the author's colours are left alone).
 */
function backdropFor(el: Element, view: Window): Rgba | null {
  const layers: Rgba[] = [];
  let node: Element | null = el;
  while (node) {
    const style = view.getComputedStyle(node);
    if (style.backgroundImage && style.backgroundImage !== 'none') return null;
    const bg = parseCssColor(style.backgroundColor);
    if (bg && bg.a > 0) {
      layers.push(bg);
      if (bg.a >= 1) break;
    }
    node = node.parentElement;
  }
  let result: Rgba = { r: 255, g: 255, b: 255, a: 1 };
  for (let i = layers.length - 1; i >= 0; i -= 1) result = composite(layers[i] as Rgba, result);
  return result;
}

const isZero = (value: string): boolean => value !== '' && Number.parseFloat(value) === 0;

/**
 * True for text the author concealed on purpose: preheaders and spacers hidden with display:none,
 * visibility:hidden, transparent or zero-opacity text, zero font-size, a zero height or max-height
 * box that clips its content, or `mso-hide:all`. Ancestors count, because hiding is usually done on
 * a wrapper. Recolouring such text would reveal what the sender hid.
 */
function isConcealed(el: Element, view: Window): boolean {
  let node: Element | null = el;
  for (let depth = 0; node && depth < MAX_ANCESTORS; depth += 1) {
    const style = view.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
    if (isZero(style.opacity) || isZero(style.fontSize)) return true;
    const clips = style.overflow !== 'visible' || style.overflowY !== 'visible';
    if (clips && (isZero(style.maxHeight) || isZero(style.height))) return true;
    if (MSO_HIDE_RE.test(node.getAttribute('style') ?? '')) return true;
    node = node.parentElement;
  }
  return false;
}

/**
 * Walks the rendered message and recolours text that cannot be read against the colour actually
 * painted behind it. This happens when mail relies on a background image (blocked until the reader
 * allows images), a `text` attribute that the reader's own body colour overrides, or a dark wrapper
 * that was not painted. Only `color` (and, for links, an underline) of the affected element
 * changes. Markup and the sanitizer are untouched. Concealed text is never touched. Returns the
 * number of elements recoloured.
 */
export function fixUnreadableText(doc: Document): number {
  const view = doc.defaultView;
  if (!view || !doc.body) return 0;
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
  const seen = new Set<Element>();
  let fixed = 0;
  while (seen.size < MAX_TEXT_PARENTS && walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.nodeValue || !node.nodeValue.trim()) continue;
    const el = node.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    const text = parseCssColor(view.getComputedStyle(el).color);
    if (!text || text.a === 0 || isConcealed(el, view)) continue;
    const backdrop = backdropFor(el, view);
    if (!backdrop) continue;
    let replacement = readableTextColor(text, backdrop);
    if (!replacement) continue;
    const anchor = el.closest('a');
    if (anchor) {
      // Keep a link recognisable: a blue that reads on this backdrop, plus an underline.
      replacement = readableLinkColor(backdrop) ?? replacement;
      (anchor as HTMLElement).style.setProperty('text-decoration', 'underline');
    }
    (el as HTMLElement).style.setProperty('color', replacement, 'important');
    fixed += 1;
  }
  return fixed;
}
