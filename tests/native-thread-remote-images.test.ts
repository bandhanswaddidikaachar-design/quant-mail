import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sanitizeMailHtml } from '../src/html-sanitizer.js';
import { toggleImageConsent } from '../apps/mobile/src/lib/html-image.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const thread = read('../apps/mobile/src/screens/ThreadScreen.tsx');
const reader = read('../apps/mobile/src/components/HtmlMessageView.tsx');

describe('remote image consent', () => {
  it.each(['', 'duplicate-id'])('isolates distinct messages even when IDs match (%s)', (id) => {
    const first = { id };
    const second = { id };
    const empty = new Set<typeof first>();
    const selected = toggleImageConsent(empty, first);
    expect(empty.size).toBe(0);
    expect(selected.has(first)).toBe(true);
    expect(selected.has(second)).toBe(false);
    expect(selected.has({ ...first })).toBe(false);
    const both = toggleImageConsent(selected, second);
    const remaining = toggleImageConsent(both, first);
    expect(remaining.has(first)).toBe(false);
    expect(remaining.has(second)).toBe(true);
  });

  it('gates image mounting and puts controls in the individual expanded body', () => {
    expect(thread).toContain('imagesAllowedFor.has(message)');
    expect(thread).toContain('toggleImageConsent(current, message)');
    expect(thread).toContain('allowRemoteImages={imagesAllowed}');
    expect(thread).toContain('renderImageControls=');
    expect(thread).toMatch(/setImagesAllowedFor\(new Set\(\)\);\s*}\s*, \[threadId\]\)/);
    expect(thread).not.toContain('sanitizeMailHtml(');
    expect(reader).toContain('if (!allowRemoteImages) return null;');
    expect(reader).toContain('renderImageControls?.(prepared.hidden)');
  });
});

describe('per-message blocked counts from the real sanitizer', () => {
  const messageA = '<p>Offer</p><img src="https://cdn.example/a.png" width="600">';
  const messageB =
    '<p>Logo</p><img src="https://t.example/pixel.gif" width="1" height="1">' +
    '<img src="https://cdn.example/b.png" width="600">';

  it('counts remote images per message while blocked and keeps their src out of markup', () => {
    const a = sanitizeMailHtml(messageA, { blockRemoteImages: true });
    const b = sanitizeMailHtml(messageB, { blockRemoteImages: true });
    expect(a.blockedTrackersCount).toBe(1);
    expect(b.blockedTrackersCount).toBe(2);
    expect(a.safeHtml).not.toMatch(/\ssrc=/);
    expect(b.safeHtml).not.toMatch(/\ssrc=/);
    expect(a.safeHtml).toContain('data-quant-blocked-src="https://cdn.example/a.png"');
    expect(b.safeHtml).toContain('data-quant-blocked-src="https://cdn.example/b.png"');
  });

  it('keeps tracking pixels blocked after consent', () => {
    const a = sanitizeMailHtml(messageA, { blockRemoteImages: false });
    const b = sanitizeMailHtml(messageB, { blockRemoteImages: false });
    expect(a.blockedTrackersCount).toBe(0);
    expect(b.blockedTrackersCount).toBe(1);
    expect(a.safeHtml).toContain('src="https://cdn.example/a.png"');
    expect(b.safeHtml).toContain('src="https://cdn.example/b.png"');
    expect(b.safeHtml).toContain('data-quant-blocked-src="https://t.example/pixel.gif"');
    expect(b.safeHtml).not.toMatch(/\ssrc="https:\/\/t\.example\/pixel\.gif"/);
  });
});
