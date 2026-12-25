import { describe, expect, it } from 'vitest';
import { adaptToDark, fixUnreadableText, restoreOriginalColors } from './mail-frame-contrast';
import { contrastRatio, parseCssColor, type Rgba } from './mail-contrast';

/**
 * Minimal fake DOM: just the surface adaptToDark / fixUnreadableText use. The repo has no jsdom, and
 * these tests only need computed colour = authored value, overridden by inline style (which is what
 * the module writes).
 */
class FakeStyle {
  private map = new Map<string, { value: string; priority: string }>();
  setProperty(prop: string, value: string, priority = ''): void {
    this.map.set(prop, { value, priority });
  }
  getPropertyValue(prop: string): string {
    return this.map.get(prop)?.value ?? '';
  }
  getPropertyPriority(prop: string): string {
    return this.map.get(prop)?.priority ?? '';
  }
  removeProperty(prop: string): void {
    this.map.delete(prop);
  }
  entries(): string {
    return JSON.stringify([...this.map.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }
}

class FakeText {
  parentElement: FakeEl | null = null;
  constructor(public nodeValue: string) {}
}

class FakeEl {
  parentElement: FakeEl | null = null;
  childNodes: Array<FakeEl | FakeText> = [];
  style = new FakeStyle();
  constructor(
    public tagName: string,
    public authored: Record<string, string> = {},
    public attrs: Record<string, string> = {},
  ) {}
  append(...children: Array<FakeEl | FakeText | string>): this {
    for (const child of children) {
      const node = typeof child === 'string' ? new FakeText(child) : child;
      node.parentElement = this;
      this.childNodes.push(node);
    }
    return this;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  closest(tag: string): FakeEl | null {
    let node: FakeEl | null = this;
    while (node) {
      if (node.tagName === tag) return node;
      node = node.parentElement;
    }
    return null;
  }
  descendants(): FakeEl[] {
    const out: FakeEl[] = [];
    for (const child of this.childNodes) {
      if (child instanceof FakeEl) out.push(child, ...child.descendants());
    }
    return out;
  }
  querySelectorAll(_selector: string): FakeEl[] {
    return this.descendants();
  }
  texts(): FakeText[] {
    const out: FakeText[] = [];
    for (const child of this.childNodes) {
      if (child instanceof FakeText) out.push(child);
      else out.push(...child.texts());
    }
    return out;
  }
}

function computedFor(el: FakeEl): Record<string, string> {
  const pick = (cssProp: string, key: string, fallback: string, inherit: boolean): string => {
    const inline = el.style.getPropertyValue(cssProp);
    if (inline) return inline;
    let node: FakeEl | null = el;
    while (node) {
      const value = node.authored[key];
      if (value !== undefined) return value;
      if (!inherit) break;
      node = node.parentElement;
    }
    return fallback;
  };
  return {
    color: pick('color', 'color', '#16181c', true),
    backgroundColor: pick('background-color', 'backgroundColor', 'rgba(0, 0, 0, 0)', false),
    backgroundImage: pick('background-image', 'backgroundImage', 'none', false),
    display: pick('display', 'display', 'block', false),
    visibility: pick('visibility', 'visibility', 'visible', true),
    opacity: pick('opacity', 'opacity', '1', false),
    fontSize: pick('font-size', 'fontSize', '14px', true),
    overflow: pick('overflow', 'overflow', 'visible', false),
    overflowY: pick('overflow-y', 'overflowY', 'visible', false),
    maxHeight: pick('max-height', 'maxHeight', 'none', false),
    height: pick('height', 'height', 'auto', false),
  };
}

function makeDoc(build: (body: FakeEl) => void): Document {
  const body = new FakeEl('body', { backgroundColor: '#ffffff' });
  build(body);
  const doc = {
    body,
    defaultView: { getComputedStyle: (el: FakeEl) => computedFor(el) },
    createTreeWalker: (root: FakeEl) => {
      const nodes = root.texts();
      let index = -1;
      return {
        currentNode: root as unknown,
        nextNode(): FakeText | null {
          index += 1;
          const next = nodes[index] ?? null;
          if (next) this.currentNode = next;
          return next;
        },
      };
    },
  };
  return doc as unknown as Document;
}

function snapshot(doc: Document): string {
  const body = (doc as unknown as { body: FakeEl }).body;
  return [body, ...body.descendants()].map((el) => el.style.entries()).join('|');
}

function inlineColor(el: FakeEl, prop: string): Rgba {
  const parsed = parseCssColor(el.style.getPropertyValue(prop));
  expect(parsed, `${el.tagName} ${prop}`).not.toBeNull();
  return parsed as Rgba;
}

/** A newsletter written for white paper: white card, dark text, grey footer, brand button, link. */
function newsletter(doc: FakeEl): { card: FakeEl; title: FakeEl; foot: FakeEl; button: FakeEl; link: FakeEl; hidden: FakeEl } {
  const card = new FakeEl('div', { backgroundColor: '#ffffff' });
  const title = new FakeEl('h1', { color: '#16181c' }).append('Welcome back');
  const foot = new FakeEl('p', { color: '#5f6368', backgroundColor: '#f1f3f4' }).append('You get this because you signed up');
  const button = new FakeEl('td', { color: '#ffffff', backgroundColor: '#1a73e8' }).append('Open');
  const link = new FakeEl('a', { color: '#0b57d0' }).append('Unsubscribe');
  const hidden = new FakeEl('div', { color: '#ffffff', display: 'none' }).append('preheader text');
  card.append(title, foot, button, new FakeEl('p').append(link), hidden);
  doc.append(card);
  return { card, title, foot, button, link, hidden };
}

describe('adaptToDark runs once per document', () => {
  it('changes colours on the first call and is a no-op on the next four', () => {
    let parts!: ReturnType<typeof newsletter>;
    const doc = makeDoc((body) => {
      parts = newsletter(body);
    });
    expect(adaptToDark(doc)).toBeGreaterThan(0);
    const first = snapshot(doc);
    for (let i = 0; i < 4; i += 1) expect(adaptToDark(doc)).toBe(0);
    expect(snapshot(doc)).toBe(first);

    const canvas = inlineColor(parts.card, 'background-color');
    expect(canvas.r).toBeLessThan(60);
    expect(contrastRatio(inlineColor(parts.title, 'color'), canvas)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps brand buttons and hidden text as authored', () => {
    let parts!: ReturnType<typeof newsletter>;
    const doc = makeDoc((body) => {
      parts = newsletter(body);
    });
    adaptToDark(doc);
    expect(parts.button.style.getPropertyValue('background-color')).toBe('');
    expect(parts.button.style.getPropertyValue('color')).toBe('');
    expect(parts.hidden.style.getPropertyValue('color')).toBe('');
  });

  it('lightens a coloured link on the dark card', () => {
    let parts!: ReturnType<typeof newsletter>;
    const doc = makeDoc((body) => {
      parts = newsletter(body);
    });
    adaptToDark(doc);
    const link = inlineColor(parts.link, 'color');
    expect(contrastRatio(link, inlineColor(parts.card, 'background-color'))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('theme switch re-derives from the originals', () => {
  it('dark to light to dark restores the same values', () => {
    const doc = makeDoc((body) => {
      newsletter(body);
    });
    adaptToDark(doc);
    const dark1 = snapshot(doc);

    fixUnreadableText(doc);
    const light = snapshot(doc);
    const lightFresh = makeDoc((body) => {
      newsletter(body);
    });
    fixUnreadableText(lightFresh);
    expect(light).toBe(snapshot(lightFresh));
    expect(light).not.toBe(dark1);

    adaptToDark(doc);
    expect(snapshot(doc)).toBe(dark1);

    fixUnreadableText(doc);
    expect(snapshot(doc)).toBe(light);
  });

  it('calling the same mode repeatedly after a switch stays stable', () => {
    const doc = makeDoc((body) => {
      newsletter(body);
    });
    adaptToDark(doc);
    fixUnreadableText(doc);
    const light = snapshot(doc);
    for (let i = 0; i < 5; i += 1) expect(fixUnreadableText(doc)).toBe(0);
    expect(snapshot(doc)).toBe(light);
  });
});

describe('restoreOriginalColors', () => {
  it('puts back the exact inline values, including a pre-existing important colour', () => {
    let parts!: ReturnType<typeof newsletter>;
    const doc = makeDoc((body) => {
      parts = newsletter(body);
      parts.title.style.setProperty('color', '#222222', 'important');
    });
    const before = snapshot(doc);
    adaptToDark(doc);
    expect(snapshot(doc)).not.toBe(before);
    restoreOriginalColors(doc);
    expect(snapshot(doc)).toBe(before);
    expect(parts.title.style.getPropertyValue('color')).toBe('#222222');
    expect(parts.title.style.getPropertyPriority('color')).toBe('important');
    expect(parts.link.closest('a')?.style.getPropertyValue('text-decoration')).toBe('');
  });

  it('is safe on a document that was never adapted, and lets the next pass run again', () => {
    const doc = makeDoc((body) => {
      newsletter(body);
    });
    expect(() => restoreOriginalColors(doc)).not.toThrow();
    expect(adaptToDark(doc)).toBeGreaterThan(0);
    restoreOriginalColors(doc);
    expect(adaptToDark(doc)).toBeGreaterThan(0);
  });
});

describe('light-mode fixer shares the once-per-document rule', () => {
  it('fixes white-on-white once and underlines a recoloured link only once', () => {
    let link!: FakeEl;
    let text!: FakeEl;
    const doc = makeDoc((body) => {
      text = new FakeEl('p', { color: '#ffffff' }).append('Hero text');
      link = new FakeEl('a', { color: '#ffffff' }).append('Read more');
      body.append(text, new FakeEl('p').append(link));
    });
    expect(fixUnreadableText(doc)).toBe(2);
    const first = snapshot(doc);
    expect(fixUnreadableText(doc)).toBe(0);
    expect(snapshot(doc)).toBe(first);
    expect(contrastRatio(inlineColor(text, 'color'), { r: 255, g: 255, b: 255, a: 1 })).toBeGreaterThanOrEqual(3);
    expect(link.style.getPropertyValue('text-decoration')).toBe('underline');
  });
});
