import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composeParamsFor, offersReplyAll, recipientSummary } from '../apps/mobile/src/lib/thread-reader.js';

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const threadSource = read('../apps/mobile/src/screens/ThreadScreen.tsx');
const htmlViewSource = read('../apps/mobile/src/components/HtmlMessageView.tsx');

const slice = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start);
  expect(from, `missing start: ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
};

const me = ['me@quantmail.in'];

describe('recipientSummary', () => {
  it('collapses the user to "me" and puts it first', () => {
    expect(recipientSummary(['Me@QuantMail.in'], [], me)).toBe('to me');
    expect(recipientSummary(['ana@example.com', 'me@quantmail.in'], [], me)).toBe('to me, ana@example.com');
  });

  it('names at most two recipients and counts the rest, including Cc', () => {
    expect(recipientSummary(['a@example.com', 'b@example.com', 'c@example.com'], ['d@example.com'], me)).toBe(
      'to a@example.com, b@example.com +2',
    );
    expect(recipientSummary(['me@quantmail.in', 'a@example.com'], ['b@example.com'], me)).toBe('to me, a@example.com +1');
  });

  it('drops duplicates and blanks and never invents recipients', () => {
    expect(recipientSummary(['a@example.com', ' A@example.com ', ''], ['a@example.com'], me)).toBe('to a@example.com');
    expect(recipientSummary([], [], me)).toBe('to undisclosed recipients');
    expect(recipientSummary(['  '], [], me)).toBe('to undisclosed recipients');
  });
});

describe('offersReplyAll', () => {
  const context = { threadId: 't1', subject: 'Hi', selfAddresses: me };
  const base = { sender: 'ana@example.com', to: ['me@quantmail.in'], cc: [], quoted: '' };

  it('is false for a one-to-one message and true when others were addressed', () => {
    expect(offersReplyAll(base, context)).toBe(false);
    expect(offersReplyAll({ ...base, cc: ['bob@example.com'] }, context)).toBe(true);
    expect(offersReplyAll({ ...base, to: ['me@quantmail.in', 'bob@example.com'] }, context)).toBe(true);
  });

  it('ignores the sender and the user when deciding', () => {
    expect(offersReplyAll({ ...base, to: ['me@quantmail.in', 'ana@example.com'] }, context)).toBe(false);
  });

  it('is true for a message I sent to several people with no Cc, and false for one recipient', () => {
    const sent = { sender: 'me@quantmail.in', to: ['ana@example.com', 'bob@example.com'], cc: [], quoted: '' };
    expect(offersReplyAll(sent, context)).toBe(true);
    expect(offersReplyAll({ ...sent, to: ['ana@example.com'] }, context)).toBe(false);
    expect(offersReplyAll({ ...sent, to: ['ana@example.com'], cc: ['bob@example.com'] }, context)).toBe(true);
  });

  it('treats every account address of the user as me, with case and spacing differences', () => {
    const multi = { ...context, selfAddresses: ['me@quantmail.in', ' Work@Example.org '] };
    const sent = { sender: 'WORK@example.org', to: ['ana@example.com', 'me@quantmail.in'], cc: [], quoted: '' };
    expect(offersReplyAll(sent, multi)).toBe(false);
    expect(offersReplyAll({ ...sent, to: ['ana@example.com', 'me@quantmail.in', 'bob@example.com'] }, multi)).toBe(true);
    expect(offersReplyAll({ ...base, to: ['work@example.org', 'ME@quantmail.in'], cc: [] }, multi)).toBe(false);
  });

  it('does not count duplicates or blanks as extra people', () => {
    expect(offersReplyAll({ ...base, to: ['me@quantmail.in', ''], cc: ['ANA@example.com', ' '] }, context)).toBe(false);
    const sent = { sender: 'me@quantmail.in', to: ['ana@example.com', 'ANA@example.com '], cc: ['ana@example.com'], quoted: '' };
    expect(offersReplyAll(sent, context)).toBe(false);
  });

  it('agrees with what Reply all would address, and never offers an empty composer', () => {
    const cases = [
      { sender: 'me@quantmail.in', to: ['ana@example.com', 'bob@example.com'], cc: [] as string[], quoted: '' },
      { sender: 'me@quantmail.in', to: ['ana@example.com'], cc: [] as string[], quoted: '' },
      { sender: 'ana@example.com', to: ['me@quantmail.in', 'bob@example.com'], cc: [] as string[], quoted: '' },
      { sender: 'ana@example.com', to: ['me@quantmail.in'], cc: ['me@quantmail.in'], quoted: '' },
    ];
    for (const source of cases) {
      const params = composeParamsFor('replyAll', source, context);
      const everyone = [...params.to, ...(params.cc ?? [])];
      if (offersReplyAll(source, context)) expect(everyone.length).toBeGreaterThan(1);
      expect(everyone.map((a) => a.toLowerCase())).not.toContain('me@quantmail.in');
      expect(new Set(everyone.map((a) => a.toLowerCase())).size).toBe(everyone.length);
    }
  });
});

describe('composeParamsFor own-message recipients', () => {
  const context = { threadId: 't1', subject: 'Hi', selfAddresses: ['me@quantmail.in', 'work@example.org'] };

  it('drops all of my accounts and case-insensitive duplicates from the primary recipients', () => {
    const source = {
      sender: 'WORK@example.org',
      to: ['ana@example.com', 'Ana@Example.com', 'me@quantmail.in', ' ', 'bob@example.com'],
      cc: ['bob@example.com', 'cara@example.com'],
      quoted: '',
    };
    expect(composeParamsFor('reply', source, context).to).toEqual(['ana@example.com', 'bob@example.com']);
    const all = composeParamsFor('replyAll', source, context);
    expect(all.to).toEqual(['ana@example.com', 'bob@example.com']);
    expect(all.cc).toEqual(['cara@example.com']);
  });

  it('keeps replying to someone else as a single recipient', () => {
    const source = { sender: 'ana@example.com', to: ['me@quantmail.in', 'bob@example.com'], cc: [], quoted: '' };
    expect(composeParamsFor('reply', source, context).to).toEqual(['ana@example.com']);
    expect(composeParamsFor('replyAll', source, context).cc).toEqual(['bob@example.com']);
  });
});

describe('ThreadScreen Gmail-style reader wiring', () => {
  it('shows the subject as a large title with a star toggle that uses the existing flag patch', () => {
    const row = slice(threadSource, '<View style={styles.subjectRow}>', '{messages.length > 1 ? (');
    expect(row).toContain('accessibilityRole="header"');
    expect(row).toContain("applyPatch({ flagged: !thread.flagged }, 'flag')");
    expect(row).toContain('accessibilityState={{ selected: !!thread.flagged, disabled: busyAction !== null }}');
    expect(threadSource).toContain("const starLabel = thread.flagged ? 'Remove star' : 'Star conversation';");
    expect(threadSource).toMatch(/subject: \{\n\s+flex: 1,[\s\S]*?fontSize: typography\.fontSizes\.xl/);
    expect(threadSource).toMatch(/starButton: \{\n\s+width: MIN_TOUCH,\n\s+height: MIN_TOUCH,/);
  });

  it('keeps the folder chip but no longer duplicates the star as a read-only chip', () => {
    const chips = slice(threadSource, 'const labelChips = useMemo', 'const appliedLabelIds');
    expect(chips).toContain("key: 'folder'");
    expect(chips).not.toContain("text: 'Starred'");
  });

  it('puts a "to me" details expander under the sender and keeps the full recipient list behind it', () => {
    const block = slice(threadSource, '<View style={styles.expandedBody}>', '<View style={styles.metaRow}>');
    expect(block).toContain('recipientSummary(to, cc, accounts.map((account) => account.email))');
    expect(block).toContain("accessibilityLabel={recipientsOpen ? 'Hide recipients' : 'Show recipients'}");
    expect(block).toContain('accessibilityState={{ expanded: recipientsOpen }}');
    expect(block).toContain('<ChevronDown');
    expect(block).toContain("`To: ${to.join(', ') || 'Undisclosed recipients'}`");
    expect(block).toContain("`Cc: ${cc.join(', ')}`");
    expect(block).toContain('{recipientsOpen ? (');
  });

  it('keeps per-message quick Reply and more actions and the top action bar', () => {
    expect(threadSource).toContain("onPress={() => composeFromThread('reply', undefined, message)}");
    expect(threadSource).toContain('openMessageMenu(message)');
    const bar = slice(threadSource, 'const topBar = (', 'if (loading) {');
    for (const label of ['"Back"', '"Archive"', '"Delete"', '"More actions"']) expect(bar).toContain(`accessibilityLabel=${label}`);
    expect(bar).toContain("thread.unread ? 'Mark as read' : 'Mark as unread'");
  });

  it('docks separate Reply and Forward pills wired to the existing handlers, adding Reply all only when useful', () => {
    const dock = slice(threadSource, '<View style={styles.actionBar}>', '<Modal visible={menuOpen}');
    expect(dock).toContain("composeFromThread('reply')");
    expect(dock).toContain("composeFromThread('forward')");
    expect(dock).toMatch(/\{canReplyAll \? \([\s\S]*composeFromThread\('replyAll'\)[\s\S]*\) : null\}/);
    expect(dock.indexOf("composeFromThread('reply')")).toBeLessThan(dock.indexOf("composeFromThread('forward')"));
    const styles = slice(threadSource, '  actionBar: {', '  actionLabel: {');
    expect(styles).toContain("borderRadius: radii.full");
    expect(styles).toContain('minHeight: MIN_TOUCH + 4');
    expect(threadSource).toContain('const canReplyAll = lastMessage');
  });

  it('keeps the reply-source fields identical for every compose path', () => {
    const source = slice(threadSource, 'const replySourceOf = (message: Message): ReplySource => ({', '/** Reply / Reply all / Forward');
    for (const field of ['messageId: message.messageId', 'references: message.references', 'sender: senderAddressOf(message)', 'to: recipientListOf(message)', 'cc: ccListOf(message)', 'quoted: quoteMessage(message)']) {
      expect(source).toContain(field);
    }
    expect(threadSource).toContain('message ? replySourceOf(message) :');
  });

  it('leaves remote-image gating and the sanitizer untouched', () => {
    expect(threadSource).toContain('allowRemoteImages={imagesAllowed}');
    expect(threadSource).toContain('toggleImageConsent(current, message)');
    expect(threadSource).not.toContain('sanitizeMailHtml(');
    expect(htmlViewSource).toContain("sanitizeMailHtml(source, { blockRemoteImages: true })");
  });
});

describe('HtmlMessageView renders on the theme canvas', () => {
  it('styles every text block from theme colors, so dark theme never shows dark-on-dark author colors', () => {
    const parser = slice(htmlViewSource, 'function parseHtml', 'function headingStyle');
    expect(parser).not.toMatch(/\bcolor\b|bgcolor|background/i);
    const styles = htmlViewSource.slice(htmlViewSource.indexOf('const useStyles = makeStyles'));
    expect(styles).toMatch(/paragraph: \{\n\s+color: colors\.text,/);
    expect(styles).toMatch(/heading: \{\n\s+color: colors\.text,/);
    expect(styles).toContain('color: colors.accent');
  });
});
