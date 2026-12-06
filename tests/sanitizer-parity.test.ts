import { describe, expect, it } from 'vitest';
import { sanitizeMailHtml as packageSanitize } from '../src/html-sanitizer.js';
import { sanitizeMailHtml as webSanitize } from '../apps/web/src/lib/html-sanitizer.js';
import { SANITIZER_VECTORS } from './sanitizer-vectors.js';

/**
 * Parity is proven by behavior, not only by file equality: the same vector table runs
 * against every sanitizer copy, and the copies must produce identical output.
 */
const SANITIZERS = [
  ['package (src/html-sanitizer.ts)', packageSanitize],
  ['web (apps/web/src/lib/html-sanitizer.ts)', webSanitize],
] as const;

describe.each(SANITIZERS)('%s', (_label, sanitize) => {
  it.each(SANITIZER_VECTORS.map((v) => [v.name, v] as const))('%s', (_name, vector) => {
    const result = sanitize(vector.html, { blockRemoteImages: vector.blockRemoteImages ?? false });
    for (const pattern of vector.reject ?? []) expect(result.safeHtml).not.toMatch(pattern);
    for (const text of vector.keep ?? []) expect(result.safeHtml).toContain(text);
    for (const pattern of vector.match ?? []) expect(result.safeHtml).toMatch(pattern);
    if (vector.trackers !== undefined) expect(result.blockedTrackersCount).toBe(vector.trackers);
  });
});

describe('sanitizer copies agree', () => {
  it.each(SANITIZER_VECTORS.map((v) => [v.name, v] as const))('%s', (_name, vector) => {
    const options = { blockRemoteImages: vector.blockRemoteImages ?? false };
    expect(webSanitize(vector.html, options)).toEqual(packageSanitize(vector.html, options));
  });
});
