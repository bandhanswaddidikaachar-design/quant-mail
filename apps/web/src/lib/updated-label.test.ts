import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAIL_CHIPS } from './mail-header';
import { updatedLabel } from './updated-label';

describe('updatedLabel', () => {
  const t0 = 1_700_000_000_000;

  it.each<[string, number | null, number, boolean, string]>([
    ['syncing wins over any stamp', t0, t0 + 5_000, true, 'Updating\u2026'],
    ['no successful load yet', null, t0, false, ''],
    ['seconds ago', t0, t0 + 59_000, false, 'Updated just now'],
    ['clock behind the stamp', t0, t0 - 10_000, false, 'Updated just now'],
    ['one minute', t0, t0 + 60_000, false, 'Updated 1m ago'],
    ['59 minutes', t0, t0 + 59 * 60_000, false, 'Updated 59m ago'],
    ['one hour', t0, t0 + 60 * 60_000, false, 'Updated 1h ago'],
    ['23 hours', t0, t0 + 23 * 3_600_000, false, 'Updated 23h ago'],
    ['two days', t0, t0 + 48 * 3_600_000, false, 'Updated 2d ago'],
    ['non-finite stamp', Number.NaN, t0, false, ''],
    ['non-finite clock', t0, Number.NaN, false, ''],
  ])('%s', (_name, updatedAt, now, syncing, expected) => {
    expect(updatedLabel(updatedAt, now, syncing)).toBe(expected);
  });
});

describe('phone Inbox matches the native Inbox (Wave 70)', () => {
  const list = readFileSync(new URL('../components/MailList.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../styles/mail.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const phoneStart = css.indexOf('@media (max-width: 767px)');
  const phone = css.slice(phoneStart, css.indexOf('@media', phoneStart + 1));

  it('gives every Quick views chip an icon, in the native order', () => {
    expect(MAIL_CHIPS.map((chip) => chip.id)).toEqual(['INBOX', 'UNREAD', 'STARRED', 'DRAFTS', 'SENT']);
    expect(list).toMatch(/UNREAD: Mail,\s*STARRED: Star,\s*DRAFTS: FileText,\s*SENT: Send,/);
    const chips = list.slice(list.indexOf('<div className="mail-phone-chips"'));
    expect(chips.slice(0, chips.indexOf('</div>'))).toContain('<MailChipIcon id={chip.id} />');
  });

  it('keeps the icons decorative so the chip name stays its label', () => {
    expect(list).toContain('return <Icon size={18} aria-hidden />;');
    expect(list).toContain('className="mail-phone-title-icon" aria-hidden');
  });

  it('shows the account and the update line under the title, with a chevron-only folders button', () => {
    const head = list.slice(list.indexOf('<div className="mail-phone-head">'), list.indexOf('<div className="focus-filter-bar">'));
    expect(head.match(/<h1\b/g)).toHaveLength(1);
    expect(head).toContain('<FolderTitleIcon folder={subtitle} />');
    expect(head).toContain('updatedLabel(updatedAt, clock, syncing)');
    expect(head).toContain('aria-label="Open folders"');
    for (const button of head.match(/<button[\s\S]*?<\/button>/g) ?? []) {
      expect(button.includes('<h1')).toBe(false);
    }
  });

  it('never claims an update while the list failed or is loading', () => {
    expect(list).toContain('if (!syncing && !listError) setUpdatedAt(Date.now());');
  });

  it('draws the selected All/Focused/Other segment as a filled pill, on phones only', () => {
    expect(phone).toMatch(/\.focus-filter-bar \.focus-tab\[aria-selected='true'\] \{[^}]*background: var\(--text\);/);
  });

  it('draws the row control as an outline flag on phones and keeps the star on wider screens', () => {
    const row = list.slice(list.indexOf('className={`thread-star'));
    expect(row.slice(0, row.indexOf('</button>'))).toContain('<Flag size={22}');
    expect(row.slice(0, row.indexOf('</button>'))).toContain('className="thread-star-star"');
    expect(phone).toMatch(/\.thread-row \.thread-star-star \{\s*display: none;/);
    expect(phone).toMatch(/\.thread-row \.thread-star-flag \{\s*display: block;/);
    const before = css.slice(0, phoneStart);
    expect(before).not.toContain('.thread-star-flag');
    expect(css.slice(css.indexOf('@media', phoneStart + 1))).toMatch(/\.thread-star-flag \{\s*display: none;/);
  });

  it('keeps the phone header, Focus tabs and Quick views chips in ONE sticky block inside the scroller', () => {
    const scroller = list.indexOf('className="list-scroll"');
    const stickyStart = list.indexOf('<div className="focus-filter-sticky"');
    expect(scroller).toBeGreaterThan(0);
    expect(stickyStart).toBeGreaterThan(scroller);
    // Walk the div nesting from the sticky block's opening tag to find where it closes.
    const tags = /<div\b|<\/div>/g;
    tags.lastIndex = stickyStart;
    let depth = 0;
    let stickyEnd = -1;
    for (let match = tags.exec(list); match; match = tags.exec(list)) {
      depth += match[0] === '<div' ? 1 : -1;
      if (depth === 0) {
        stickyEnd = match.index;
        break;
      }
    }
    expect(stickyEnd).toBeGreaterThan(stickyStart);
    for (const marker of ['<div className="mail-phone-head">', '<div className="focus-filter-bar">', '<div className="mail-phone-chips"']) {
      const at = list.indexOf(marker, stickyStart);
      expect(at, marker).toBeGreaterThan(stickyStart);
      expect(at, marker).toBeLessThan(stickyEnd);
    }
    // A single sticky offset: no second sticky rule on the chips or the header.
    expect(phone).not.toMatch(/\.mail-phone-(chips|head)\s*\{[^}]*position:\s*sticky/);
    expect(css).toMatch(/\.focus-filter-sticky \{\s*position: sticky;\s*top: 0;/);
  });

  it('maps every list subtitle MailApp can produce to a folder icon, with Mail as the only fallback', () => {
    const app = readFileSync(new URL('../components/MailApp.tsx', import.meta.url), 'utf8');
    const shorts = [...app.matchAll(/short: '([a-z]+)'/g)].map((match) => match[1]);
    expect(shorts).toEqual(expect.arrayContaining(['inbox', 'flagged', 'sent', 'drafts', 'snoozed', 'archive', 'spam', 'trash']));
    const table = list.slice(list.indexOf('const FOLDER_TITLE_ICONS'), list.indexOf('export function folderTitleIcon'));
    for (const key of [...shorts, 'label', 'view', 'category']) {
      expect(table, key).toMatch(new RegExp(`\\b${key}: \\w+,`));
    }
    expect(table).toContain("'all folders': Search,");
    expect(list).toContain('return FOLDER_TITLE_ICONS[subtitle.toLowerCase()] ?? Mail;');
  });

  it('fades the right edge of the chips row from the row scroll position, phone only, with no fade when unsupported', () => {
    expect(css).toMatch(/@property --chips-fade-end \{[^}]*initial-value: 0px;/);
    expect(css).toMatch(/@keyframes chips-fade-end \{\s*from \{ --chips-fade-end: 28px; \}\s*to \{ --chips-fade-end: 0px; \}/);
    // The initial value is 0px, so a browser without scroll-driven animation shows no fade.
    expect(phone).toMatch(/@supports \(animation-timeline: scroll\(\)\) \{\s*\.mail-phone-chips \{[^}]*animation-timeline: scroll\(self inline\);/);
    expect(phone).toMatch(/mask-image: linear-gradient\(to right, #000 calc\(100% - var\(--chips-fade-end\)\), transparent\);/);
    // The mask is never set outside the supported, phone-only block.
    expect(css.slice(0, phoneStart)).not.toMatch(/\.mail-phone-chips[^{]*\{[^}]*mask-image/);
  });

  it('moves the unread dot into the left gutter with no ring, on phones only', () => {
    expect(phone).toMatch(/\.thread-row > \.unread-dot \{\s*left: 4px;\s*box-shadow: none;/);
    // The desktop dot keeps its position and ring.
    expect(css.slice(0, phoneStart)).toMatch(/\.thread-row > \.unread-dot \{[^}]*left: 5px;[^}]*box-shadow: 0 0 0 3px/);
  });

  it('keeps the star toggle accessible: same name, pressed state and handler', () => {
    const row = list.slice(list.indexOf('className={`thread-star'));
    const button = row.slice(0, row.indexOf('</button>'));
    expect(button).toContain("aria-label={thread.flagged ? 'Remove star' : 'Add star'}");
    expect(button).toContain('aria-pressed={thread.flagged}');
    expect(button).toContain('void toggleThreadStar(thread);');
  });
});
