import { describe, expect, it } from 'vitest';
import { buildMimeMessage } from '../src/multi-account-sync.js';
import {
  buildDeliveryStatusNotification,
  decodeMimeHeader,
  decodeRfc2047Header,
  decodeTransferEncodedText,
  repairUtf8Mojibake,
  type SovereignBounce,
} from '../src/sovereign-mail-engine.js';

function extractSubject(raw: string): string {
  const match = /^Subject:[ \t]*(.*(?:\r\n[ \t].*)*)/im.exec(raw);
  return (match?.[1] ?? '').replace(/\r\n[ \t]+/g, ' ').trim();
}

function asLatin1Mojibake(value: string): string {
  return Buffer.from(value, 'utf8').toString('latin1');
}

describe('sovereign UTF-8 MIME header decoding', () => {
  it('round-trips em-dash and curly-quote subjects through the real MIME encoder', () => {
    const subject = 'Quarterly review — “Q4” results';
    const raw = buildMimeMessage({
      from: 'Alex <alex@quantmail.in>',
      to: ['bob@example.org'],
      subject,
      text: 'Body',
      messageId: '<utf8-1@quantmail.in>',
    });

    const encoded = extractSubject(raw);
    expect(encoded).not.toContain(subject);
    expect(encoded).toMatch(/=\?UTF-8\?B\?/i);

    const decoded = decodeMimeHeader(encoded);
    expect(decoded).toBe(subject);
    expect(decoded).not.toContain('â€”');
    expect(decoded).not.toContain('Ã');
    expect(decodeRfc2047Header(encoded)).toBe(subject);
  });

  it('round-trips a Hindi subject with no mojibake', () => {
    const subject = 'नमस्ते — क्वांटमेल परीक्षण';
    const raw = buildMimeMessage({
      from: 'Alex <alex@quantmail.in>',
      to: ['bob@example.org'],
      subject,
      text: 'Body',
      messageId: '<utf8-2@quantmail.in>',
    });

    const encoded = extractSubject(raw);
    const decoded = decodeMimeHeader(encoded);
    expect(decoded).toBe(subject);
    expect(decoded).not.toContain('à¤');
    expect(decoded).not.toContain('Ã');
    expect(decoded).not.toContain('â€”');
  });

  it('joins folded adjacent encoded words, including a multi-byte character split across words', () => {
    const subject = 'Hi — नमस्ते';
    const bytes = Buffer.from(subject, 'utf8');
    const first = bytes.subarray(0, 4).toString('base64');
    const second = bytes.subarray(4).toString('base64');
    const header = `=?utf-8?B?${first}?=\r\n\t=?UTF-8?B?${second}?=`;

    expect(decodeMimeHeader(header)).toBe(subject);
  });

  it('handles Q encoding and charset names case-insensitively without corrupting Latin-1', () => {
    const latin1 = '=?iso-8859-1?Q?Caf=E9?=';
    expect(decodeMimeHeader(latin1)).toBe('Café');

    const mixed = '=?ISO-8859-1?Q?Caf=E9?=  =?windows-1252?Q?_=97_=93hi=94?=';
    expect(decodeMimeHeader(mixed)).toBe('Café — “hi”');
    expect(decodeMimeHeader('=?US-ASCII?Q?plain=20text?=')).toBe('plain text');
  });

  it('repairs single and double UTF-8-as-latin1/Windows-1252 mojibake in raw headers', () => {
    const subject = 'Meeting — “Q4” résumé नमस्ते';
    expect(repairUtf8Mojibake('â€”')).toBe('—');
    expect(repairUtf8Mojibake('Ã©')).toBe('é');
    expect(repairUtf8Mojibake(asLatin1Mojibake(subject))).toBe(subject);

    const once = asLatin1Mojibake(subject);
    const twice = asLatin1Mojibake(once);
    expect(repairUtf8Mojibake(twice)).toBe(subject);
    expect(decodeMimeHeader(asLatin1Mojibake(subject))).toBe(subject);
    expect(repairUtf8Mojibake('Café crème')).toBe('Café crème');
  });

  it('decodes quoted-printable and base64 bodies in the declared UTF-8 charset', () => {
    const text = 'Hello — नमस्ते';
    const qp = 'Hello =E2=80=94 =E0=A4=A8=E0=A4=AE=E0=A4=B8=E0=A5=8D=E0=A4=A4=E0=A5=87';
    expect(decodeTransferEncodedText(qp, 'quoted-printable', 'utf-8')).toBe(text);

    const b64 = Buffer.from(text, 'utf8').toString('base64');
    expect(decodeTransferEncodedText(b64, 'base64', 'utf-8')).toBe(text);
    expect(decodeTransferEncodedText(asLatin1Mojibake(text), '8bit', 'utf-8')).toBe(text);
  });

  it('builds a clean bounce subject from an RFC 2047 / mojibake original header', () => {
    const subject = 'Review — “Q4” नमस्ते';
    const encodedOriginal = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
    const bounce: SovereignBounce = {
      messageId: '<m-utf8@quantmail.in>',
      originalSender: 'alice@quantmail.in',
      reason: 'rejected',
      recipients: [{ recipient: 'ghost@elsewhere.net', code: '550', message: '5.1.1 user unknown' }],
      originalHeaders: `From: alice@quantmail.in\r\nSubject: ${encodedOriginal}\r\nMessage-ID: <m-utf8@quantmail.in>`,
    };

    const report = buildDeliveryStatusNotification(bounce, {
      reportingMta: 'mail.quantmail.in',
      now: new Date('2026-12-04T00:00:00Z'),
    });
    const bounceSubject = extractSubject(report);
    expect(bounceSubject).not.toContain('=?UTF-8?B?=?UTF-8');
    expect(decodeMimeHeader(bounceSubject)).toBe(`Undeliverable: ${subject}`);

    const mojibakeBounce: SovereignBounce = {
      ...bounce,
      originalHeaders: `Subject: ${asLatin1Mojibake(subject)}`,
    };
    const mojibakeReport = buildDeliveryStatusNotification(mojibakeBounce, {
      reportingMta: 'mail.quantmail.in',
      now: new Date('2026-12-04T00:00:00Z'),
    });
    expect(decodeMimeHeader(extractSubject(mojibakeReport))).toBe(`Undeliverable: ${subject}`);
  });
});
