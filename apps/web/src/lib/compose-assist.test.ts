import { describe, expect, it } from 'vitest';
import {
  REPLY_CONTEXT_MAX_CHARS,
  buildReplyContext,
  findReplyTarget,
  htmlToPlainText,
  firstInvalidField,
  invalidRecipients,
  minimizedBodyText,
  optionId,
  quickScheduleTime,
  resolvedTimeLabel,
  shouldAutosave,
  trapFocusIndex,
} from './compose-assist';

const message = {
  messageId: '<m2@x>',
  from: { name: 'Asha', address: 'asha@example.test' },
  date: '2026-01-02T10:00:00Z',
  subject: 'Plan',
  body: 'Can we meet Friday?\n> older quoted line\n\n\n\nThanks',
};

describe('buildReplyContext', () => {
  it('returns undefined without a message or text', () => {
    expect(buildReplyContext(undefined)).toBeUndefined();
    expect(buildReplyContext({ messageId: 'a', body: '  ' })).toBeUndefined();
  });

  it('includes sender and text, drops quoted lines and collapses blank runs', () => {
    const out = buildReplyContext(message) ?? '';
    expect(out).toContain('From: Asha <asha@example.test>');
    expect(out).toContain('Can we meet Friday?');
    expect(out).not.toContain('older quoted line');
    expect(out).not.toMatch(/\n{3,}/);
  });

  it('falls back to stripped HTML without scripts, tags or raw markup', () => {
    const out = buildReplyContext({ messageId: 'a', htmlBody: '<div>Hi<script>alert(1)</script><br>there &amp; <b>you</b></div>' }) ?? '';
    expect(out).toBe('Hi\nthere & you');
    expect(htmlToPlainText('<style>p{}</style><p>x</p>')).toBe('x\n');
  });

  it('truncates to the bound', () => {
    const out = buildReplyContext({ messageId: 'a', body: 'x'.repeat(REPLY_CONTEXT_MAX_CHARS * 2) }) ?? '';
    expect(out.length).toBe(REPLY_CONTEXT_MAX_CHARS);
    expect(out.endsWith('…')).toBe(true);
    expect(buildReplyContext({ messageId: 'a', body: 'x'.repeat(50) }, 10)?.length).toBe(10);
  });
});

describe('minimizedBodyText', () => {
  it('keeps line breaks from block markup and collapses blank runs', () => {
    expect(minimizedBodyText('<div>Line one</div><div><br></div><div><br></div><div>Line two<br>Line three</div>')).toBe(
      'Line one\n\nLine two\nLine three',
    );
  });

  it('does not keep scripts or tags', () => {
    expect(minimizedBodyText('<div>Hi<script>x()</script> <b>there</b></div>')).toBe('Hi there');
  });
});

describe('findReplyTarget', () => {
  it('matches by message id only', () => {
    const list = [{ messageId: '<m1@x>' }, { messageId: '<m2@x>' }];
    expect(findReplyTarget(list, '<m2@x>')).toBe(list[1]);
    expect(findReplyTarget(list, undefined)).toBeUndefined();
    expect(findReplyTarget(list, '<none>')).toBeUndefined();
  });
});

describe('combobox and recipients', () => {
  it('builds distinct option ids per field', () => {
    expect(optionId('qc-1-to', 2)).toBe('qc-1-to-opt-2');
    expect(optionId('qc-1-to', 0)).not.toBe(optionId('qc-1-cc', 0));
  });

  it('lists invalid addresses', () => {
    expect(invalidRecipients(['a@b.co', 'nope', 'x@y'])).toEqual(['nope', 'x@y']);
  });
});

describe('firstInvalidField', () => {
  it('returns null when every address is valid', () => {
    expect(firstInvalidField({ to: ['a@b.co'], cc: ['c@d.co'], bcc: [] })).toBeNull();
  });

  it('checks To, then Cc, then Bcc', () => {
    expect(firstInvalidField({ to: ['a@b.co'], cc: ['bad-cc'], bcc: ['bad-bcc'] })).toEqual({ field: 'cc', address: 'bad-cc' });
    expect(firstInvalidField({ to: ['bad-to'], cc: ['bad-cc'], bcc: [] })).toEqual({ field: 'to', address: 'bad-to' });
    expect(firstInvalidField({ to: [], cc: [], bcc: ['x@y'] })).toEqual({ field: 'bcc', address: 'x@y' });
  });
});

describe('quick schedule times', () => {
  const now = new Date(2026, 11, 23, 15, 45);

  it('resolves one hour from now and tomorrow at 9:00 local time', () => {
    expect(quickScheduleTime('plus1h', now).getTime()).toBe(now.getTime() + 3_600_000);
    const tomorrow = quickScheduleTime('tomorrow', now);
    expect([tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), tomorrow.getHours(), tomorrow.getMinutes()]).toEqual([2026, 11, 24, 9, 0]);
  });

  it('rolls over month and year ends', () => {
    const t = quickScheduleTime('tomorrow', new Date(2026, 11, 31, 23, 30));
    expect([t.getFullYear(), t.getMonth(), t.getDate(), t.getHours()]).toEqual([2027, 0, 1, 9]);
  });

  it('labels today, tomorrow with weekday, and later dates with month and day', () => {
    expect(resolvedTimeLabel(new Date(2026, 11, 23, 16, 45), now, 'en-US')).toBe('Today, 4:45 PM');
    expect(resolvedTimeLabel(new Date(2026, 11, 24, 9, 0), now, 'en-US')).toBe('Tomorrow, Thu 9:00 AM');
    expect(resolvedTimeLabel(new Date(2026, 11, 26, 9, 0), now, 'en-US')).toBe('Sat, Dec 26, 9:00 AM');
  });

  it('says Tomorrow when one hour from late evening crosses midnight', () => {
    const late = new Date(2026, 11, 23, 23, 30);
    expect(resolvedTimeLabel(quickScheduleTime('plus1h', late), late, 'en-US')).toBe('Tomorrow, Thu 12:30 AM');
  });
});

describe('trapFocusIndex', () => {
  it('wraps forward and backward and enters from outside', () => {
    expect(trapFocusIndex(3, 2, false)).toBe(0);
    expect(trapFocusIndex(3, 0, true)).toBe(2);
    expect(trapFocusIndex(3, 1, false)).toBe(2);
    expect(trapFocusIndex(3, -1, false)).toBe(0);
    expect(trapFocusIndex(3, -1, true)).toBe(2);
    expect(trapFocusIndex(0, -1, false)).toBe(-1);
  });
});

describe('shouldAutosave', () => {
  const base = { dirty: true, autosaving: false, sending: false, closed: false, hasContent: true };
  it('saves dirty content', () => expect(shouldAutosave(base)).toBe(true));
  it.each([
    ['clean', { dirty: false }],
    ['already saving', { autosaving: true }],
    ['sending', { sending: true }],
    ['closed or discarded', { closed: true }],
    ['empty', { hasContent: false }],
  ])('skips when %s', (_name, patch) => expect(shouldAutosave({ ...base, ...patch })).toBe(false));
});
