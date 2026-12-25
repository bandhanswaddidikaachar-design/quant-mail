import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DARK_CANVAS,
  contrastRatio,
  darkBackgroundFor,
  darkTextFor,
  hslToRgb,
  isDarkThemeAttribute,
  parseCssColor,
  relativeLuminance,
  rgbToHsl,
  toHex,
  type Rgba,
} from './mail-contrast';
import { folderLabel, recipientSummary } from './reader-gmail';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const c = (value: string): Rgba => {
  const parsed = parseCssColor(value);
  expect(parsed, value).not.toBeNull();
  return parsed as Rgba;
};
const lum = (hex: string | null): number => relativeLuminance(c(hex as string));

describe('hsl round trip', () => {
  it('converts back to the same colour', () => {
    for (const hex of ['#ff0000', '#0b72b8', '#16181c', '#f2f2f2', '#6a1b9a']) {
      const back = hslToRgb(rgbToHsl(c(hex)));
      expect(toHex(back), hex).toBe(hex);
    }
  });
});

describe('isDarkThemeAttribute', () => {
  it('is dark for system and dark, light only when chosen explicitly', () => {
    expect(isDarkThemeAttribute(null)).toBe(true);
    expect(isDarkThemeAttribute(undefined)).toBe(true);
    expect(isDarkThemeAttribute('dark')).toBe(true);
    expect(isDarkThemeAttribute('light')).toBe(false);
  });
});

describe('darkBackgroundFor', () => {
  it('turns white, grey and pastel panels dark', () => {
    for (const hex of ['#ffffff', '#f5f5f5', '#eeeeee', '#e8f0fe', '#fff8e1', '#fde7e9']) {
      const dark = darkBackgroundFor(c(hex));
      expect(dark, hex).not.toBeNull();
      expect(lum(dark), hex).toBeLessThan(0.05);
    }
  });

  it('keeps dark backgrounds and saturated brand colours', () => {
    for (const hex of ['#000000', '#111111', '#202124', '#0b57d0', '#1a73e8', '#d93025', '#188038', '#6a1b9a']) {
      expect(darkBackgroundFor(c(hex)), hex).toBeNull();
    }
  });

  it('ignores a transparent background and keeps alpha on translucent ones', () => {
    expect(darkBackgroundFor({ r: 255, g: 255, b: 255, a: 0 })).toBeNull();
    expect(darkBackgroundFor({ r: 255, g: 255, b: 255, a: 0.5 })).toMatch(/^rgba\(/);
  });

  it('keeps a faint trace of the hue so tinted panels stay distinguishable', () => {
    const blue = rgbToHsl(c(darkBackgroundFor(c('#e8f0fe')) as string));
    expect(blue.h).toBeGreaterThan(200);
    expect(blue.h).toBeLessThan(240);
    const white = darkBackgroundFor(c('#ffffff')) as string;
    expect(lum(white)).toBeLessThan(lum(darkBackgroundFor(c('#d0d0d0')) as string) + 0.05);
  });
});

describe('darkTextFor', () => {
  const canvas = c(DARK_CANVAS);

  it('lightens dark text on the dark canvas and keeps hierarchy', () => {
    const body = darkTextFor(c('#16181c'), canvas) as string;
    const muted = darkTextFor(c('#5f6368'), canvas) as string;
    expect(contrastRatio(c(body), canvas)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(c(muted), canvas)).toBeGreaterThanOrEqual(4.5);
    expect(lum(body)).toBeGreaterThan(lum(muted));
  });

  it('keeps the hue of a coloured link while making it readable', () => {
    const link = darkTextFor(c('#0b57d0'), canvas) as string;
    expect(contrastRatio(c(link), canvas)).toBeGreaterThanOrEqual(4.5);
    const hue = rgbToHsl(c(link)).h;
    expect(hue).toBeGreaterThan(200);
    expect(hue).toBeLessThan(240);
  });

  it('leaves text that already reads alone', () => {
    expect(darkTextFor(c('#e8eaed'), canvas)).toBeNull();
    expect(darkTextFor(c('#ffffff'), c('#000000'))).toBeNull();
  });

  it('trusts the sender pairing on a brand backdrop down to 3:1', () => {
    expect(darkTextFor(c('#ffffff'), c('#1a73e8'))).toBeNull();
    expect(darkTextFor(c('#1a73e8'), c('#1a73e8'))).not.toBeNull();
  });

  it('always returns something that reads on a dark backdrop', () => {
    for (const hex of ['#000000', '#16181c', '#333333', '#7a7f87', '#0b72b8', '#d93025']) {
      const fixed = darkTextFor(c(hex), canvas);
      const used = fixed ? c(fixed) : c(hex);
      expect(contrastRatio(used, canvas), hex).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('folderLabel', () => {
  it('names the folder for the chip', () => {
    expect(folderLabel('INBOX')).toBe('Inbox');
    expect(folderLabel('trash')).toBe('Trash');
    expect(folderLabel('SCHEDULED')).toBe('Scheduled');
    expect(folderLabel('')).toBe('Inbox');
    expect(folderLabel(undefined)).toBe('Inbox');
    expect(folderLabel('WEIRD')).toBe('Weird');
  });
});

describe('recipientSummary', () => {
  const me = { address: 'Me@Example.com', name: 'Me Myself' };
  const bob = { address: 'bob@example.com', name: 'Bob' };
  const raw = { address: 'raw@example.com' };

  it('says "me" for the signed-in address, case-insensitively, and puts it first', () => {
    expect(recipientSummary([bob, me], 'me@example.com')).toBe('me, Bob');
  });

  it('falls back to names, then addresses, with a +N tail', () => {
    expect(recipientSummary([bob, raw], '')).toBe('Bob, raw@example.com');
    expect(recipientSummary([bob, raw, me], 'nobody@example.com')).toBe('Bob, raw@example.com +1');
    expect(recipientSummary([bob, raw, me], 'me@example.com', 2)).toBe('me, Bob +1');
  });

  it('is empty without recipients and ignores entries with no address', () => {
    expect(recipientSummary([], 'me@example.com')).toBe('');
    expect(recipientSummary(undefined, 'me@example.com')).toBe('');
    expect(recipientSummary([{ address: '' }], 'me@example.com')).toBe('');
  });
});

describe('phone reader wiring', () => {
  const view = read('../components/ThreadView.tsx');
  const css = read('../styles/thread.css');
  const frame = read('./mail-frame-contrast.ts');

  it('shows the subject with a star toggle wired to the existing flag patch', () => {
    expect(view).toContain('className={`reader-star${thread.flagged ? \' is-on\' : \'\'}`}');
    expect(view).toContain('aria-pressed={thread.flagged}');
    expect(view).toContain("onClick={() => onPatch({ flagged: !thread.flagged }, thread.flagged ? 'Flag removed' : 'Thread flagged')}");
    expect(view).toContain('<span className="reader-folder-chip">{folderLabel(thread.folder)}</span>');
  });

  it('keeps the mobile top bar actions: back, archive, delete, mark unread, more', () => {
    const bar = view.slice(view.indexOf('className="reader-mobile-bar"'), view.indexOf('className="reader-mobile-bar"') + 3600);
    for (const label of ['aria-label="Back to message list"', 'aria-label="Archive"', 'aria-label="Delete"', 'More conversation actions']) {
      expect(bar, label).toContain(label);
    }
    expect(bar).toContain("thread.unread ? 'Mark as read' : 'Mark as unread'");
  });

  it('adds a sticky Reply / Forward dock on the existing handlers and hides it while replying', () => {
    const dock = view.slice(view.indexOf('className="reader-dock"'), view.indexOf('{moreOpen ? ('));
    expect(view).toContain('{replyFocused ? null : (');
    expect(dock).toContain('onClick={focusReply}');
    expect(dock).toContain('onClick={onForward}');
    expect(dock).toContain('onClick={onReplyAll}');
    expect(dock).toContain('{onForward ? (');
    expect(css).toMatch(/\.reader-dock \{[^}]*display: flex;[^}]*\}/);
    expect(css).toContain('min-height: 48px;');
  });

  it('hides every new phone control on desktop and in print', () => {
    const base = css.slice(css.indexOf('.reader-dock,\n.reader-star'), css.indexOf('.frame-wrap.is-dark'));
    expect(base).toContain('display: none;');
    for (const selector of ['.reader-dock', '.reader-star', '.reader-folder-chip-row', '.msg-head-more']) {
      expect(base).toContain(selector);
    }
    expect(css).toContain('@media print {\n  .reader-dock,');
  });

  it('gives the sender row a details chevron, a time, quick reply and a 44px more button', () => {
    expect(view).toContain('className={`msg-details-chevron${detailsShown ?');
    expect(view).toContain('aria-label={detailsShown ? \'Hide details\' : \'Show details\'}');
    expect(view).toContain('className="msg-head-more"');
    expect(css).toMatch(/\.msg-head-more \{[^}]*width: 44px;[^}]*height: 44px;/);
    expect(view).toContain('recipientSummary(message.to, selfEmail)');
  });

  it('renders on a dark canvas in the dark theme and still adapts mail colours', () => {
    expect(view).toContain('bodyFor(message, imagesAllowed, quotedOpen, darkReader)');
    expect(view).toContain('<MailFrame title={`Message body from ${message.from.address}`} srcDoc={rendered.content} dark={darkReader} />');
    expect(view).toContain('color-scheme: ${p.scheme}');
    expect(view).toContain('adaptToDark(doc);');
    const fit = view.slice(view.indexOf('if (dark) {'), view.indexOf('}, [srcDoc, dark]);'));
    expect(fit.indexOf('adaptToDark(doc)')).toBeLessThan(fit.indexOf('matchBackground(frame, doc)'));
    expect(fit).toContain('fixUnreadableText(doc)');
  });

  it('never recolours images or touches markup, and keeps hidden text hidden', () => {
    const dark = frame.slice(frame.indexOf('export function adaptToDark'));
    expect(dark).not.toMatch(/innerHTML|outerHTML|insertAdjacent|setAttribute|\.src\b|filter/);
    expect(dark).toContain("style.backgroundImage !== 'none') continue;");
    expect(dark).toContain('isConcealed(el, view)');
    expect(dark).toContain("setTracked(state, el, 'background-color'");
    expect(dark).toContain("setTracked(state, el, 'color'");
    // Every write is tracked, so a theme switch can restore the author's inline values.
    expect(dark).not.toMatch(/\.style\.setProperty/);
  });

  it('leaves the sanitizer, the CSP, the sandbox and the image gating unchanged', () => {
    expect(view).toContain('blockRemoteImages: !allowRemoteImages');
    expect(view).toContain("img-src cid: data:${allowRemoteImages ? ' https: http:' : ''}");
    expect(view).toContain('sandbox="allow-popups allow-same-origin"');
    expect(view).toContain('const imagesAllowed = autoImages || imagesAllowedFor.has(message.id);');
    expect(read('./html-sanitizer.ts')).not.toMatch(/adaptToDark|darkReader|DARK_CANVAS/);
  });
});
