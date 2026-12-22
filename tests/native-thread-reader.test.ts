import { describe, expect, it } from 'vitest';
import {
  composeParamsFor,
  contentBottomPadding,
  folderDisplayName,
  hasForwardMarker,
  initialExpandedKeys,
  isExpanded,
  overridesForAll,
  quotedTailIndex,
  splitPlainQuoted,
  toggledOverrides,
  type ReplyContext,
  type ReplySource,
} from '../apps/mobile/src/lib/thread-reader.js';

describe('reader expand rules', () => {
  const items = [
    { key: 'a', unread: false },
    { key: 'b', unread: true },
    { key: 'c' },
    { key: 'd', unread: false },
  ];

  it('opens the latest and every unread message by default', () => {
    expect([...initialExpandedKeys(items)].sort()).toEqual(['b', 'd']);
    expect([...initialExpandedKeys([])]).toEqual([]);
    expect([...initialExpandedKeys([{ key: 'only' }])]).toEqual(['only']);
  });

  it('lets an explicit toggle win over the default, both ways', () => {
    const defaults = initialExpandedKeys(items);
    let overrides: Record<string, boolean> = {};
    expect(isExpanded('a', overrides, defaults)).toBe(false);
    overrides = toggledOverrides('a', overrides, defaults);
    expect(isExpanded('a', overrides, defaults)).toBe(true);
    overrides = toggledOverrides('d', overrides, defaults);
    expect(isExpanded('d', overrides, defaults)).toBe(false);
    overrides = toggledOverrides('d', overrides, defaults);
    expect(isExpanded('d', overrides, defaults)).toBe(true);
  });

  it('expands or collapses everything', () => {
    const defaults = initialExpandedKeys(items);
    const keys = items.map((item) => item.key);
    const open = overridesForAll(keys, true);
    expect(keys.every((key) => isExpanded(key, open, defaults))).toBe(true);
    const closed = overridesForAll(keys, false);
    expect(keys.some((key) => isExpanded(key, closed, defaults))).toBe(false);
  });
});

describe('per-message compose params', () => {
  const context: ReplyContext = {
    threadId: 't1',
    subject: 'Project update',
    accountId: 'acc1',
    selfAddresses: ['Me@QuantMail.in'],
  };
  const older: ReplySource = {
    messageId: '<m1@x>',
    references: ['<m0@x>'],
    sender: 'sam@partner.com',
    to: ['me@quantmail.in', 'lee@partner.com'],
    cc: ['kim@partner.com', 'SAM@partner.com'],
    quoted: '\n\nOn ..., Sam wrote:\n> hi',
  };

  it('replies to the chosen message with its own Message-ID and references', () => {
    const params = composeParamsFor('reply', older, context);
    expect(params).toMatchObject({
      threadId: 't1',
      accountId: 'acc1',
      inReplyTo: '<m1@x>',
      references: ['<m0@x>', '<m1@x>'],
      subject: 'Re: Project update',
      to: ['sam@partner.com'],
      mode: 'reply',
    });
    expect(params.cc).toBeUndefined();
  });

  it('reply all keeps everyone except me and the sender, without duplicates', () => {
    const params = composeParamsFor('replyAll', older, context);
    expect(params.to).toEqual(['sam@partner.com']);
    expect(params.cc).toEqual(['lee@partner.com', 'kim@partner.com']);
  });

  it('replying to my own message goes to its recipients', () => {
    const mine: ReplySource = { ...older, sender: 'me@quantmail.in', to: ['alex@x.com', 'me@quantmail.in'], cc: ['bo@x.com'] };
    expect(composeParamsFor('reply', mine, context).to).toEqual(['alex@x.com']);
    const all = composeParamsFor('replyAll', mine, context);
    expect(all.to).toEqual(['alex@x.com']);
    expect(all.cc).toEqual(['bo@x.com']);
  });

  it('forward quotes that message and has no recipients', () => {
    const params = composeParamsFor('forward', older, context);
    expect(params.to).toEqual([]);
    expect(params.subject).toBe('Fwd: Project update');
    expect(params.body).toBe(older.quoted);
    expect(params.inReplyTo).toBe('<m1@x>');
  });

  it('does not double prefixes and copes with missing ids', () => {
    const params = composeParamsFor('reply', { ...older, messageId: null, references: null }, { ...context, subject: 'RE: Project update' });
    expect(params.subject).toBe('RE: Project update');
    expect(params.inReplyTo).toBeUndefined();
    expect(params.references).toEqual([]);
    expect(composeParamsFor('reply', older, { ...context, subject: '' }).subject).toBe('Re:');
  });

  it('passes a quick-reply body only on Reply', () => {
    expect(composeParamsFor('reply', older, context, 'Thanks!').body).toBe('Thanks!');
    expect(composeParamsFor('replyAll', older, context, 'Thanks!').body).toBeUndefined();
  });
});

describe('quoted history folding', () => {
  it('splits plain text at "On ... wrote:"', () => {
    const text = 'Sounds good.\nSee you Friday.\n\nOn Tue, 23 Dec 2026 at 10:00, Sam <sam@x.com> wrote:\n> Can we meet?\n> Thanks';
    const split = splitPlainQuoted(text);
    expect(split.visible).toBe('Sounds good.\nSee you Friday.');
    expect(split.quoted.startsWith('On Tue')).toBe(true);
  });

  it('splits at "> " lines and Original Message headers', () => {
    expect(splitPlainQuoted('Yes\n> earlier text').visible).toBe('Yes');
    expect(splitPlainQuoted('Ok\n-----Original Message-----\nFrom: a').quoted).toMatch(/^-----Original/);
  });

  it('never folds forwarded mail, and "From:" alone is not a quote marker', () => {
    const gmailForward =
      'FYI, see below.\n\n---------- Forwarded message ---------\nFrom: Sam <sam@x.com>\nDate: Tue, 23 Dec 2026\nSubject: Plan\nTo: me@quantmail.in\n\nThe full plan is attached.\n> an old quote inside the forward';
    expect(splitPlainQuoted(gmailForward)).toEqual({ visible: gmailForward, quoted: '' });
    const appleForward = 'Look at this\n\nBegin forwarded message:\n\nFrom: Artsy <info@x.net>\n> quoted';
    expect(splitPlainQuoted(appleForward).quoted).toBe('');
    const fromLine = 'Hello all,\nFrom: the team, thanks for a great year.\nSee you in January.';
    expect(splitPlainQuoted(fromLine)).toEqual({ visible: fromLine, quoted: '' });
    expect(hasForwardMarker('---------- Forwarded message ---------')).toBe(true);
    expect(hasForwardMarker('Begin forwarded message:')).toBe(true);
    expect(hasForwardMarker('I forwarded it yesterday')).toBe(false);
  });

  it('never hides the whole message or folds without a quote', () => {
    expect(splitPlainQuoted('> only a quote\n> more')).toEqual({ visible: '> only a quote\n> more', quoted: '' });
    expect(splitPlainQuoted('Plain note, nothing quoted.')).toEqual({ visible: 'Plain note, nothing quoted.', quoted: '' });
    expect(splitPlainQuoted('')).toEqual({ visible: '', quoted: '' });
    expect(splitPlainQuoted('Hi\nOn Monday we ship')).toEqual({ visible: 'Hi\nOn Monday we ship', quoted: '' });
  });

  it('finds the trailing blockquote run and its "wrote:" header in HTML blocks', () => {
    const blocks = [
      { quote: false, text: 'Thanks, works for me.' },
      { quote: false, text: 'On 6 Oct 2025, at 6:32 PM, Artsy <info@x.net> wrote:' },
      { quote: true, text: 'Discover new works' },
      { quote: true, text: 'Unsubscribe' },
    ];
    expect(quotedTailIndex(blocks)).toBe(1);
    expect(quotedTailIndex(blocks.slice(0, 1))).toBe(-1);
    expect(quotedTailIndex([{ quote: true, text: 'all quoted' }])).toBe(-1);
    expect(quotedTailIndex([{ quote: false, text: 'a' }, { quote: true, text: 'q' }, { quote: false, text: 'after' }])).toBe(-1);
    expect(quotedTailIndex([{ quote: false, text: 'a' }, { quote: true, text: 'q' }, { quote: false, text: '  ' }])).toBe(1);
  });

  it('never folds an HTML forward (Apple Mail blockquote type=cite, Gmail gmail_quote)', () => {
    const apple = [
      { quote: false, text: 'Thought you would like this.' },
      { quote: false, text: 'Begin forwarded message:' },
      { quote: true, text: 'From: Artsy <info@x.net>' },
      { quote: true, text: 'New works for Alex' },
    ];
    expect(quotedTailIndex(apple)).toBe(-1);
    const gmail = [
      { quote: false, text: 'FYI' },
      { quote: true, text: '---------- Forwarded message --------- From: Sam' },
      { quote: true, text: 'The plan' },
    ];
    expect(quotedTailIndex(gmail)).toBe(-1);
    const fromParagraph = [
      { quote: false, text: 'From: the team' },
      { quote: true, text: 'quoted' },
    ];
    expect(quotedTailIndex(fromParagraph)).toBe(1);
  });
});

describe('reader chrome helpers', () => {
  it('shows human folder names', () => {
    expect(folderDisplayName('ARCHIVE')).toBe('Archive');
    expect(folderDisplayName('inbox')).toBe('Inbox');
    expect(folderDisplayName('CUSTOM_LABEL')).toBe('Custom label');
    expect(folderDisplayName(undefined)).toBe('Mail');
  });

  it('pads the list by the measured dock, with the old estimates before layout', () => {
    expect(contentBottomPadding(0, 34, true)).toBe(170);
    expect(contentBottomPadding(0, 34, false)).toBe(122);
    expect(contentBottomPadding(150.2, 34, true)).toBe(163);
    expect(contentBottomPadding(Number.NaN, -1, false)).toBe(88);
  });
});
