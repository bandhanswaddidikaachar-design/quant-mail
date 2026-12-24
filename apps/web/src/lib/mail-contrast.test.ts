import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  composite,
  contrastRatio,
  parseCssColor,
  readableTextColor,
  readableLinkColor,
  LINK_ON_DARK,
  LINK_ON_LIGHT,
  MAIL_INK,
  MAIL_PAPER,
  type Rgba,
} from './mail-contrast';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const color = (value: string): Rgba => {
  const parsed = parseCssColor(value);
  expect(parsed, value).not.toBeNull();
  return parsed as Rgba;
};

describe('parseCssColor', () => {
  it('reads computed rgb/rgba and hex forms', () => {
    expect(parseCssColor('rgb(255, 0, 10)')).toEqual({ r: 255, g: 0, b: 10, a: 1 });
    expect(parseCssColor('rgba(0, 0, 0, 0.5)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(parseCssColor('rgb(0 0 0 / 50%)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(parseCssColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseCssColor('#16181c')).toEqual({ r: 22, g: 24, b: 28, a: 1 });
  });

  it('rejects anything else', () => {
    for (const value of ['', '  ', 'transparent', 'red', 'rgb(1,2)', 'url(x)', 'rgb(1,2,3', null, undefined]) {
      expect(parseCssColor(value as string | null | undefined)).toBeNull();
    }
  });
});

describe('contrast maths', () => {
  it('matches the WCAG extremes', () => {
    expect(contrastRatio(color('#000'), color('#fff'))).toBeCloseTo(21, 1);
    expect(contrastRatio(color('#fff'), color('#fff'))).toBeCloseTo(1, 5);
  });

  it('composites translucent colour over an opaque base', () => {
    const mixed = composite({ r: 0, g: 0, b: 0, a: 0.5 }, color('#fff'));
    expect(Math.round(mixed.r)).toBe(128);
    expect(mixed.a).toBe(1);
  });
});

describe('readableTextColor (the reader bug: unreadable text on the painted backdrop)', () => {
  it('leaves readable pairs alone', () => {
    expect(readableTextColor(color(MAIL_INK), color('#ffffff'))).toBeNull();
    expect(readableTextColor(color('#ffffff'), color('#111111'))).toBeNull();
    expect(readableTextColor(color('#0b72b8'), color('#ffffff'))).toBeNull();
  });

  it('turns white text on the white reader canvas dark (blocked hero image)', () => {
    expect(readableTextColor(color('#ffffff'), color('#ffffff'))).toBe(MAIL_INK);
    expect(readableTextColor(color('#f5f5f5'), { r: 0, g: 0, b: 0, a: 0 })).toBe(MAIL_INK);
  });

  it('turns the reader dark ink light when the mail paints a dark backdrop (body bgcolor)', () => {
    expect(readableTextColor(color(MAIL_INK), color('#000000'))).toBe(MAIL_PAPER);
    expect(readableTextColor(color(MAIL_INK), color('#0a1a40'))).toBe(MAIL_PAPER);
  });

  it('judges translucent text and backdrops after compositing on white', () => {
    expect(readableTextColor({ r: 255, g: 255, b: 255, a: 0.2 }, color('#ffffff'))).toBe(MAIL_INK);
    expect(readableTextColor(color('#ffffff'), { r: 0, g: 0, b: 0, a: 0.05 })).toBe(MAIL_INK);
  });

  it('keeps deliberate mid-contrast brand colours', () => {
    expect(readableTextColor(color('#7a7f87'), color('#ffffff'))).toBeNull();
  });
});

describe('readableLinkColor', () => {
  it('uses the reader blue on light backdrops and a light blue on dark ones', () => {
    expect(readableLinkColor(color('#ffffff'))).toBe(LINK_ON_LIGHT);
    expect(readableLinkColor(color('#000000'))).toBe(LINK_ON_DARK);
    expect(readableLinkColor(color('#111111'))).toBe(LINK_ON_DARK);
  });

  it('returns a colour that reaches AA on every backdrop it accepts', () => {
    for (const bg of ['#ffffff', '#f2f2f2', '#000000', '#202124', '#0a1a40']) {
      const backdrop = color(bg);
      const chosen = readableLinkColor(backdrop);
      if (chosen) expect(contrastRatio(color(chosen), backdrop)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('gives up on mid-tone backdrops where neither blue reads', () => {
    expect(readableLinkColor(color('#4a86d4'))).toBeNull();
  });
});

describe('reader wiring', () => {
  const view = read('../components/ThreadView.tsx');
  const frame = read('./mail-frame-contrast.ts');
  const pure = read('./mail-contrast.ts');

  it('runs the fixer after the background match inside the frame fit (light theme)', () => {
    const fit = view.slice(view.indexOf('const fit = (): void => {'), view.indexOf('const onLoad = (): void => {'));
    const light = fit.slice(fit.indexOf('} else {'));
    expect(light.indexOf('matchBackground(frame, doc);')).toBeGreaterThan(-1);
    expect(light.indexOf('fixUnreadableText(doc);')).toBeGreaterThan(light.indexOf('matchBackground(frame, doc);'));
    expect(view).toContain("import { adaptToDark, fixUnreadableText } from '@/lib/mail-frame-contrast';");
  });

  it('only recolours text and never loosens the sanitizer or the CSP', () => {
    expect(frame).toContain("setTracked(state, el, 'color'");
    expect(frame).not.toMatch(/innerHTML|outerHTML|insertAdjacent|setAttribute|allow-scripts/);
    expect(view).toContain('sandbox="allow-popups allow-same-origin"');
    expect(view).toContain("img-src cid: data:${allowRemoteImages ? ' https: http:' : ''}");
    expect(view).toContain('blockRemoteImages: !allowRemoteImages');
    expect(pure).not.toMatch(/\b(?:document|window)\.|HTMLElement|:\s*(?:Document|Element)\b/);
  });

  it('never reveals deliberately hidden text (transparent, zero opacity, zero size, clipped, mso-hide)', () => {
    expect(frame).toContain('text.a === 0');
    expect(frame).toContain('isConcealed(el, view)');
    const concealed = frame.slice(frame.indexOf('function isConcealed'), frame.indexOf('export function fixUnreadableText'));
    expect(concealed).toContain("style.display === 'none'");
    expect(concealed).toContain("style.visibility === 'hidden'");
    expect(concealed).toContain('isZero(style.opacity)');
    expect(concealed).toContain('isZero(style.fontSize)');
    expect(concealed).toContain('isZero(style.maxHeight)');
    expect(concealed).toContain('isZero(style.height)');
    expect(concealed).toContain('MSO_HIDE_RE.test(');
    expect(frame).toContain('mso-hide\\s*:\\s*all');
    // Hiding is usually on a wrapper, so ancestors are checked too.
    expect(concealed).toContain('node = node.parentElement;');
  });

  it('keeps recoloured links recognisable', () => {
    expect(frame).toContain("el.closest('a')");
    expect(frame).toContain('readableLinkColor(backdrop)');
    expect(frame).toContain("setTracked(state, anchor, 'text-decoration', 'underline')");
  });

  it('skips elements whose real backdrop is an image it cannot measure', () => {
    expect(frame).toContain("style.backgroundImage !== 'none') return null;");
    expect(frame).toContain('if (!backdrop) continue;');
  });
});
