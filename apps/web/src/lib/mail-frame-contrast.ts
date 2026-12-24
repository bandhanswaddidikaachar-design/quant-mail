import {
  composite,
  darkBackgroundFor,
  darkTextFor,
  parseCssColor,
  readableLinkColor,
  readableTextColor,
  type Rgba,
} from './mail-contrast';

const MAX_TEXT_PARENTS = 3000;
const MAX_ANCESTORS = 40;
const MSO_HIDE_RE = /mso-hide\s*:\s*all/i;

interface SavedValue {
  value: string;
  priority: string;
}

/** What this module changed in one document: the mode, and each touched element's original inline values. */
interface AppliedState {
  mode: 'dark' | 'light';
  saved: Map<Element, Map<string, SavedValue>>;
}

const applied = new WeakMap<Document, AppliedState>();

/** Sets an inline property, remembering the element's original inline value the first time only. */
function setTracked(state: AppliedState, el: Element, prop: string, value: string, priority = ''): void {
  const style = (el as HTMLElement).style;
  let props = state.saved.get(el);
  if (!props) {
    props = new Map();
    state.saved.set(el, props);
  }
  if (!props.has(prop)) props.set(prop, { value: style.getPropertyValue(prop), priority: style.getPropertyPriority(prop) });
  style.setProperty(prop, value, priority);
}

function restoreTracked(state: AppliedState): void {
  for (const [el, props] of state.saved) {
    const style = (el as HTMLElement).style;
    for (const [prop, original] of props) {
      if (original.value === '') style.removeProperty(prop);
      else style.setProperty(prop, original.value, original.priority);
    }
  }
  state.saved.clear();
}

/**
 * Puts back every inline colour this module changed in `doc`, so the next pass derives from the
 * author's own values and never from already-adapted ones.
 */
export function restoreOriginalColors(doc: Document): void {
  const state = applied.get(doc);
  if (!state) return;
  restoreTracked(state);
  applied.delete(doc);
}

/** Starts a pass in `mode`. Returns null when this document already has that pass applied. */
function beginPass(doc: Document, mode: AppliedState['mode']): AppliedState | null {
  const existing = applied.get(doc);
  if (existing?.mode === mode) return null;
  if (existing) restoreTracked(existing);
  const state: AppliedState = { mode, saved: new Map() };
  applied.set(doc, state);
  return state;
}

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
 * changes. Markup and the sanitizer are untouched. Concealed text is never touched. Runs once per
 * document (fit() fires on every resize and image load); switching to dark mode restores the
 * originals first. Returns the number of elements recoloured.
 */
export function fixUnreadableText(doc: Document): number {
  const view = doc.defaultView;
  if (!view || !doc.body) return 0;
  const state = beginPass(doc, 'light');
  if (!state) return 0;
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
      setTracked(state, anchor, 'text-decoration', 'underline');
    }
    setTracked(state, el, 'color', replacement, 'important');
    fixed += 1;
  }
  return fixed;
}


/**
 * Gmail-style dark rendering for a mail written for white paper. Pass 1 turns light panels (white,
 * grey, pastel) into dark equivalents and leaves dark and saturated brand backgrounds alone. Pass 2
 * re-colours any text that would not read on the backdrop it now sits on, keeping link hues.
 * Images are never touched. Only inline `background-color` and `color` change; markup, the
 * sanitizer, the CSP and the sandbox are not involved. Concealed text is skipped. Runs once per
 * document, and records each element's original inline values so a mode switch re-derives from the
 * originals (see restoreOriginalColors). Returns the number of elements changed.
 */
export function adaptToDark(doc: Document): number {
  const view = doc.defaultView;
  if (!view || !doc.body) return 0;
  const state = beginPass(doc, 'dark');
  if (!state) return 0;
  const elements = [doc.body, ...Array.from(doc.body.querySelectorAll('*')).slice(0, MAX_TEXT_PARENTS)];
  let changed = 0;
  for (const el of elements) {
    const style = view.getComputedStyle(el);
    if (style.backgroundImage && style.backgroundImage !== 'none') continue;
    const bg = parseCssColor(style.backgroundColor);
    if (!bg) continue;
    const dark = darkBackgroundFor(bg);
    if (dark) {
      setTracked(state, el, 'background-color', dark, 'important');
      changed += 1;
    }
  }
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
  const seen = new Set<Element>();
  while (seen.size < MAX_TEXT_PARENTS && walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.nodeValue || !node.nodeValue.trim()) continue;
    const el = node.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    const text = parseCssColor(view.getComputedStyle(el).color);
    if (!text || text.a === 0 || isConcealed(el, view)) continue;
    const backdrop = backdropFor(el, view) ?? { r: 19, g: 19, b: 20, a: 1 };
    // A background image is unmeasurable: judge against the dark canvas the image sits on.
    const replacement = darkTextFor(text, backdrop);
    if (replacement) {
      setTracked(state, el, 'color', replacement, 'important');
      changed += 1;
    }
  }
  return changed;
}
