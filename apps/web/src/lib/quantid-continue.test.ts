import { describe, expect, it } from 'vitest';
import { quantIdContinueUrl } from './quantid-continue';

const ID = 'https://id.quantmail.in';
const search = (value: string) => `?auth=signup&continue=${encodeURIComponent(value)}`;

describe('quantIdContinueUrl', () => {
  it('accepts a Quant ID interaction page', () => {
    expect(quantIdContinueUrl(search(`${ID}/oidc/interaction/abc_DEF-1`), ID)).toBe(`${ID}/oidc/interaction/abc_DEF-1`);
  });

  it('refuses every other destination', () => {
    for (const bad of [
      'https://evil.test/oidc/interaction/abc',
      'https://id.quantmail.in.evil.test/oidc/interaction/abc',
      'http://id.quantmail.in/oidc/interaction/abc',
      'https://user@id.quantmail.in/oidc/interaction/abc',
      `${ID}/oidc/interaction/abc/confirm`,
      `${ID}/oidc/interaction/abc?x=1`,
      `${ID}/oidc/interaction/abc#x`,
      `${ID}/oidc/auth`,
      '//evil.test',
      '/oidc/interaction/abc',
      'javascript:alert(1)',
    ]) {
      expect(quantIdContinueUrl(search(bad), ID), bad).toBeNull();
    }
    expect(quantIdContinueUrl('?auth=signup', ID)).toBeNull();
  });
});
