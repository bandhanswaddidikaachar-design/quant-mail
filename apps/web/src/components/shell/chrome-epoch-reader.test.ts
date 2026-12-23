import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('reader pane gets the shell chrome epoch', () => {
  it('passes the same counter to ThreadView, right before the reader reports back', () => {
    const app = read('../MailApp.tsx');
    expect(app).toContain('chromeEpoch={chromeEpoch}\n            onChromeHiddenChange={handleReaderChromeHidden}');
  });

  it('feeds both mail panes from the one counter, so list and reader cannot disagree', () => {
    const app = read('../MailApp.tsx');
    expect(app.match(/chromeEpoch=\{chromeEpoch\}/g)).toHaveLength(2);
  });

  it('relies on ThreadView declaring the prop (web-1 owns ThreadView)', () => {
    expect(read('../ThreadView.tsx')).toMatch(/chromeEpoch\?: number;/);
  });
});
