import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

async function headerMap(): Promise<Map<string, string>> {
  const rules = await nextConfig.headers!();
  const rule = rules.find((r) => r.source === '/:path*');
  expect(rule).toBeDefined();
  return new Map(rule!.headers.map((h) => [h.key, h.value]));
}

function themeBootstrapScript(): string {
  const layout = readFileSync(new URL('./layout.tsx', import.meta.url), 'utf8');
  const match = /const THEME_BOOTSTRAP = `([^`]*)`;/.exec(layout);
  expect(match, 'THEME_BOOTSTRAP template literal not found in layout.tsx').not.toBeNull();
  const source = match![1];
  // The raw text only equals the runtime string when the literal has no escapes or interpolation.
  expect(source).not.toMatch(/\\|\$\{/);
  return source;
}

function directives(csp: string): Map<string, string[]> {
  return new Map(
    csp.split(';').map((part) => {
      const [name, ...values] = part.trim().split(/\s+/);
      return [name, values] as [string, string[]];
    }),
  );
}

describe('web security headers', () => {
  it('allows exactly the layout.tsx theme bootstrap script by sha256', async () => {
    const hash = `'sha256-${createHash('sha256').update(themeBootstrapScript(), 'utf8').digest('base64')}'`;
    const csp = (await headerMap()).get('Content-Security-Policy-Report-Only');
    expect(csp).toBeDefined();
    expect(directives(csp!).get('script-src')).toEqual(["'self'", hash]);
  });

  it('declares the agreed CSP directives', async () => {
    const d = directives((await headerMap()).get('Content-Security-Policy-Report-Only')!);
    expect(d.get('default-src')).toEqual(["'self'"]);
    expect(d.get('style-src')).toEqual(["'self'", "'unsafe-inline'"]);
    expect(d.get('img-src')).toEqual(["'self'", 'data:', 'blob:', 'https:']);
    expect(d.get('connect-src')).toEqual(["'self'", 'https://*.r2.cloudflarestorage.com']);
    expect(d.get('frame-src')).toEqual(["'self'", 'blob:']);
    expect(d.get('frame-ancestors')).toEqual(["'none'"]);
    expect(d.get('base-uri')).toEqual(["'self'"]);
    expect(d.get('form-action')).toEqual(["'self'"]);
    expect(d.get('object-src')).toEqual(["'none'"]);
  });

  it('stays report-only until deliberately switched to enforce', async () => {
    expect((await headerMap()).has('Content-Security-Policy')).toBe(false);
  });

  it('sets DENY, HSTS and Permissions-Policy', async () => {
    const h = await headerMap();
    expect(h.get('X-Frame-Options')).toBe('DENY');
    expect(h.get('Strict-Transport-Security')).toMatch(/max-age=\d{7,}/);
    expect(h.get('Permissions-Policy')).toContain('camera=()');
  });

  it('keeps Caddy X-Frame-Options for quantmail.in consistent with Next (DENY)', () => {
    const caddy = readFileSync(new URL('../../../../deploy/Caddyfile', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const block = /\nquantmail\.in, mail\.quantrinity\.in \{[\s\S]*?\n\}\n/.exec(caddy);
    expect(block).not.toBeNull();
    expect(block![0]).toContain('X-Frame-Options "DENY"');
    expect(block![0]).not.toContain('SAMEORIGIN');
    expect(block![0]).toContain('Permissions-Policy');
  });
});
