import { describe, expect, it } from 'vitest';
import { renderQuantMailHtml } from '../src/quant-mail-ui.js';

/**
 * No DOM test environment is installed, so these assert on the served page source:
 * the reader frames must stay script-less and opaque-origin, and buildSafeDoc must
 * give every message document its own restrictive CSP.
 */
const page = renderQuantMailHtml();

function buildSafeDocSource(): string {
  const start = page.indexOf('function buildSafeDoc(');
  const end = page.indexOf('function docFor(', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return page.slice(start, end);
}

describe('server UI message frame isolation', () => {
  it('sandboxes every iframe without scripts or same-origin access', () => {
    const frames = page.match(/<iframe\b[^>]*>/g) ?? [];
    expect(frames.length).toBeGreaterThanOrEqual(2);
    for (const frame of frames) {
      const sandbox = /sandbox="([^"]*)"/.exec(frame)?.[1];
      expect(sandbox, frame).toBeDefined();
      expect(sandbox).not.toMatch(/allow-scripts|allow-same-origin|allow-top-navigation|allow-forms|allow-popups-to-escape-sandbox/);
    }
  });

  it('gives the message document a CSP that blocks remote loads until images are shown', () => {
    const src = buildSafeDocSource();
    expect(src).toContain("'http-equiv', 'Content-Security-Policy'");
    expect(src).toContain(`"default-src 'none'; img-src cid: data:" + (showImages ? ' https: http:' : '')`);
    expect(src).toContain(`"; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'"`);
    // The policy goes first in <head> so it applies before any surviving <style>.
    expect(src).toContain('doc.head.insertBefore(csp, doc.head.firstChild)');
    expect(src).toContain("referrer.setAttribute('content', 'no-referrer')");
  });

  it('strips active content and tracker-only attributes in the DOM pass', () => {
    const src = buildSafeDocSource();
    expect(src).toContain("'script, noscript, object, embed, applet, iframe, base, link, meta'");
    expect(src).toContain("name.indexOf('on') === 0");
    expect(src).toContain("el.removeAttribute('srcset')");
    expect(src).toContain("el.removeAttribute('background')");
    expect(src).toContain("el.setAttribute('rel', 'noopener noreferrer')");
  });

  it('never grants allow-scripts anywhere in the shell', () => {
    expect(page).not.toMatch(/allow-scripts/);
  });

  it('keeps the inline client script syntactically valid', () => {
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '');
    expect(scripts.length).toBeGreaterThan(0);
    for (const source of scripts) expect(() => new Function(source)).not.toThrow();
  });
});
