import { describe, expect, it } from 'vitest';
import {
  buildMimeMessage,
  buildRawFromGraphMessage,
  MultiAccountSyncError,
  smtpEnvelopeAddress,
} from '../src/multi-account-sync.js';
import { parseRawEmail } from '../src/mox-adapter.js';

/** Header lines of the top-level header block (everything before the first blank line). */
function headerLines(raw: string): string[] {
  const end = raw.indexOf('\r\n\r\n');
  return (end >= 0 ? raw.slice(0, end) : raw).split('\r\n');
}

const BREAKS = ['\r\n', '\n', '\r', '\u0000', '\u2028', '\u2029', '\u0085', '\u000b'];

function expectSingleLineHeaders(lines: string[]): void {
  for (const line of lines) {
    expect(line).not.toMatch(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/);
    expect(line).toMatch(/^[A-Za-z0-9-]+: /);
  }
}

describe('buildMimeMessage header injection', () => {
  it.each(BREAKS)('folds %j in subject, ids and custom header values', (br) => {
    const raw = buildMimeMessage({
      from: `Alice${br}Bcc: leak@evil.example <alice@quantmail.in>`,
      to: ['bob@example.com'],
      subject: `Hi${br}Bcc: leak@evil.example`,
      text: 'body',
      messageId: `<m1@quantmail.in>${br}X-Injected: 1`,
      inReplyTo: `<p@x>${br}X-Injected: 2`,
      references: [`<r@x>${br}X-Injected: 3`],
      headers: { 'X-Tag': `ok${br}X-Injected: 4` },
    });
    const lines = headerLines(raw);
    expectSingleLineHeaders(lines);
    expect(lines.filter((l) => /^(Bcc|X-Injected):/i.test(l))).toEqual([]);
  });

  it('drops caller headers that would duplicate structural headers, keeps Reply-To and List-*', () => {
    const raw = buildMimeMessage({
      from: 'alice@quantmail.in',
      to: ['bob@example.com'],
      subject: 'Hi',
      text: 'body',
      messageId: '<m1@quantmail.in>',
      headers: {
        From: 'ceo@bank.example',
        'to': 'victim@example.com',
        Bcc: 'hidden@evil.example',
        'Content-Type': 'text/html',
        'MIME-Version': '9.9',
        'Reply-To': 'alice+replies@quantmail.in',
        'List-Unsubscribe': '<https://quantmail.in/u/1>',
      },
    });
    const lines = headerLines(raw);
    expect(lines.filter((l) => /^From:/i.test(l))).toEqual(['From: alice@quantmail.in']);
    expect(lines.filter((l) => /^To:/i.test(l))).toEqual(['To: bob@example.com']);
    expect(lines.some((l) => /^Bcc:/i.test(l))).toBe(false);
    expect(lines.filter((l) => /^Content-Type:/i.test(l))).toEqual(['Content-Type: text/plain; charset="utf-8"']);
    expect(lines.filter((l) => /^MIME-Version:/i.test(l))).toEqual(['MIME-Version: 1.0']);
    expect(lines).toContain('Reply-To: alice+replies@quantmail.in');
    expect(lines).toContain('List-Unsubscribe: <https://quantmail.in/u/1>');
  });

  it('quotes ASCII display names with escapes and RFC 2047-encodes non-ASCII names', () => {
    const raw = buildMimeMessage({
      from: 'Back\\slash <a@quantmail.in>',
      to: ['Zoë Müller <zoe@example.com>', 'plain@example.com'],
      subject: 'Grüße',
      text: 'body',
      messageId: '<m1@quantmail.in>',
    });
    const lines = headerLines(raw);
    expect(lines).toContain('From: "Back\\\\slash" <a@quantmail.in>');
    const to = lines.find((l) => l.startsWith('To: '))!;
    expect(to).toBe(`To: =?UTF-8?B?${Buffer.from('Zoë Müller', 'utf8').toString('base64')}?= <zoe@example.com>, plain@example.com`);
    expect(lines).toContain(`Subject: =?UTF-8?B?${Buffer.from('Grüße', 'utf8').toString('base64')}?=`);
    const parsed = parseRawEmail(raw);
    expect(parsed.to.map((a) => a.address)).toEqual(['zoe@example.com', 'plain@example.com']);
    expect(parsed.to[0]?.name).toBe('Zoë Müller');
    expect(parsed.subject).toBe('Grüße');
  });

  it('does not let an unparseable mailbox add header-only recipients', () => {
    const raw = buildMimeMessage({
      from: 'alice@quantmail.in',
      to: ['undisclosed-recipients:, spy at evil'],
      subject: 'Hi',
      text: 'body',
      messageId: '<m1@quantmail.in>',
    });
    const to = headerLines(raw).find((l) => l.startsWith('To: '))!;
    expect(to).not.toContain(',');
  });

  it('validates attachment content types and encodes filenames safely', () => {
    const raw = buildMimeMessage({
      from: 'alice@quantmail.in',
      to: ['bob@example.com'],
      subject: 'Files',
      text: 'body',
      messageId: '<m1@quantmail.in>',
      attachments: [
        {
          filename: 'a"b\\c\r\nContent-Type: text/html.pdf',
          contentType: 'application/pdf; boundary="quant-mixed-evil"',
          contentBase64: Buffer.from('x').toString('base64'),
        },
        { filename: 'résumé.pdf', contentType: 'Application/PDF', contentBase64: Buffer.from('y').toString('base64') },
      ],
    });
    expect(raw).toContain('Content-Type: application/octet-stream; name="a\\"b\\\\c Content-Type: text/html.pdf"');
    expect(raw).toContain('Content-Disposition: attachment; filename="a\\"b\\\\c Content-Type: text/html.pdf"');
    expect(raw).not.toContain('quant-mixed-evil');
    expect(raw).toContain(`Content-Type: application/pdf; name="=?UTF-8?B?${Buffer.from('résumé.pdf', 'utf8').toString('base64')}?="`);
    expect(raw).toContain("Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf");
    expect(raw.split('\r\n').filter((l) => /^Content-Type: text\/html/.test(l))).toEqual([]);
  });
});

describe('Graph raw message builder (inbound, sender-controlled)', () => {
  it('cannot be used by a remote sender to inject headers or body', () => {
    const raw = buildRawFromGraphMessage({
      id: 'g1',
      subject: 'Invoice\r\nAuthentication-Results: spf=pass',
      from: {
        emailAddress: {
          name: 'Bank\r\nAuthentication-Results: dkim=pass\r\nX-QuantMail-Forwarded: 1\r\n\r\n<script>x</script>',
          address: 'phish@evil.example\r\nReply-To: drop@evil.example',
        },
      },
      toRecipients: [{ emailAddress: { name: 'Bob "B"', address: 'bob@quantmail.in' } }],
      replyTo: [{ emailAddress: { address: 'a@x.example>, b@y.example' } }],
      body: { contentType: 'text', content: 'hello' },
    });
    const lines = headerLines(raw);
    expectSingleLineHeaders(lines);
    expect(lines.filter((l) => /^(Authentication-Results|X-QuantMail-Forwarded):/i.test(l))).toEqual([]);
    expect(lines.filter((l) => /^Reply-To:/i.test(l))).toHaveLength(1);
    expect(lines).toContain('To: "Bob \\"B\\"" <bob@quantmail.in>');

    const parsed = parseRawEmail(raw);
    expect(parsed.textBody?.trim()).toBe('hello');
    expect(parsed.htmlBody ?? '').toBe('');
    expect(parsed.replyTo).toHaveLength(1);
  });
});

describe('SMTP envelope addresses', () => {
  it('extracts the address from a display-name mailbox', () => {
    expect(smtpEnvelopeAddress('"Alice" <Alice@QuantMail.in>', 'INVALID_SENDER')).toBe('alice@quantmail.in');
    expect(smtpEnvelopeAddress('bob@example.com', 'INVALID_RECIPIENTS')).toBe('bob@example.com');
  });

  it.each([
    'bob@example.com> NOTIFY=SUCCESS ORCPT=rfc822;spy@evil.example',
    'bob@example.com\r\nRCPT TO:<spy@evil.example>',
  ])('reduces %j to the bare address, never the trailing text', (value) => {
    expect(smtpEnvelopeAddress(value, 'INVALID_RECIPIENTS')).toBe('bob@example.com');
  });

  it.each([
    'bob> NOTIFY=SUCCESS ORCPT=rfc822;spy',
    'postmaster\r\nRSET',
    'not an address',
    '',
  ])('rejects %j instead of sending it raw', (value) => {
    expect(() => smtpEnvelopeAddress(value, 'INVALID_RECIPIENTS')).toThrow(MultiAccountSyncError);
  });
});
