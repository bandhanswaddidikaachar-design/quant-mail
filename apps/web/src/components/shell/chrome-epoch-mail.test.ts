import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('mail list gets the shell chrome epoch', () => {
  it('passes the same counter the other modules read, right before the list reports back', () => {
    const app = read('../MailApp.tsx');
    expect(app).toContain('chromeEpoch={chromeEpoch}\n            onChromeHiddenChange={handleListChromeHidden}');
  });

  it('is the only mail-specific wiring: the list receives it as an optional number', () => {
    const list = read('../MailList.tsx');
    expect(list).toMatch(/chromeEpoch\?: number;/);
  });
});
