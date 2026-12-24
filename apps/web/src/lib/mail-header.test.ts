import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAIL_CHIPS, activeMailChip, chipAction, mailViewTitle, type MailScope } from './mail-header';

const inbox: MailScope = { folder: 'INBOX', folderLabel: 'Inbox' };

describe('mailViewTitle', () => {
  it.each<[string, MailScope, string]>([
    ['plain inbox', inbox, 'Inbox'],
    ['unread filter', { ...inbox, unread: true }, 'Unread'],
    ['starred filter', { ...inbox, flagged: true }, 'Starred'],
    ['both filters keep the folder name', { ...inbox, unread: true, flagged: true }, 'Inbox'],
    ['drafts', { folder: 'DRAFTS', folderLabel: 'Drafts' }, 'Drafts'],
    ['sent', { folder: 'SENT', folderLabel: 'Sent' }, 'Sent'],
    ['archive', { folder: 'ARCHIVE', folderLabel: 'Archive' }, 'Archive'],
    ['unread outside inbox keeps folder', { folder: 'ARCHIVE', folderLabel: 'Archive', unread: true }, 'Archive'],
    ['label wins', { ...inbox, unread: true, labelName: 'Work' }, 'Work'],
    ['view wins over filters', { ...inbox, flagged: true, viewName: 'VIPs' }, 'VIPs'],
    ['label wins over view', { ...inbox, labelName: 'Work', viewName: 'VIPs' }, 'Work'],
    ['search everywhere', { ...inbox, searchingEverywhere: true }, 'Search results'],
    ['category', { ...inbox, categoryLabel: 'Promotions' }, 'Promotions'],
  ])('%s', (_name, scope, title) => {
    expect(mailViewTitle(scope)).toBe(title);
  });
});

describe('activeMailChip', () => {
  it('marks the chip that produced the scope', () => {
    expect(activeMailChip(inbox)).toBe('INBOX');
    expect(activeMailChip({ ...inbox, unread: true })).toBe('UNREAD');
    expect(activeMailChip({ ...inbox, flagged: true })).toBe('STARRED');
    expect(activeMailChip({ folder: 'DRAFTS', folderLabel: 'Drafts' })).toBe('DRAFTS');
    expect(activeMailChip({ folder: 'SENT', folderLabel: 'Sent' })).toBe('SENT');
  });

  it('presses no chip for scopes a chip cannot produce', () => {
    expect(activeMailChip({ ...inbox, unread: true, flagged: true })).toBeNull();
    expect(activeMailChip({ folder: 'ARCHIVE', folderLabel: 'Archive' })).toBeNull();
    expect(activeMailChip({ ...inbox, labelName: 'Work' })).toBeNull();
    expect(activeMailChip({ ...inbox, viewName: 'VIPs' })).toBeNull();
    expect(activeMailChip({ ...inbox, categoryLabel: 'Social' })).toBeNull();
    expect(activeMailChip({ ...inbox, searchingEverywhere: true })).toBeNull();
    expect(activeMailChip({ folder: 'SENT', folderLabel: 'Sent', unread: true })).toBeNull();
  });
});

describe('chipAction round-trips with activeMailChip and the title', () => {
  it.each(MAIL_CHIPS.map((chip) => [chip.id, chip.label] as const))('%s', (id, label) => {
    const action = chipAction(id);
    const scope: MailScope = { folder: action.folder, folderLabel: label === 'Unread' || label === 'Starred' ? 'Inbox' : label, unread: action.unread, flagged: action.flagged };
    expect(activeMailChip(scope)).toBe(id);
    expect(mailViewTitle(scope)).toBe(label);
  });

  it('lists the native chip set in native order', () => {
    expect(MAIL_CHIPS.map((chip) => chip.id)).toEqual(['INBOX', 'UNREAD', 'STARRED', 'DRAFTS', 'SENT']);
  });
});

describe('phone header heading (verify-2 #488)', () => {
  const list = readFileSync(new URL('../components/MailList.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../styles/mail.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const headStart = list.indexOf('<div className="mail-phone-head">');
  const head = list.slice(headStart, list.indexOf('<div className="focus-filter-bar">', headStart));

  it('renders exactly one real h1 in the phone header', () => {
    expect(headStart).toBeGreaterThan(0);
    expect(head.match(/<h1\b/g)).toHaveLength(1);
    expect(/role="heading"/.test(head)).toBe(false);
  });

  it('orders the sticky block like the native inbox: header, Focused/Other + Filter, then chips (#501)', () => {
    const sticky = list.indexOf('<div className="focus-filter-sticky"');
    const tabs = list.indexOf('<div className="focus-filter-bar">', sticky);
    const chips = list.indexOf('<div className="mail-phone-chips"', sticky);
    expect(sticky).toBeLessThan(headStart);
    expect(headStart).toBeLessThan(tabs);
    expect(tabs).toBeLessThan(chips);
  });

  it('keeps that h1 outside every button (button children are presentational)', () => {
    for (const button of head.match(/<button[\s\S]*?<\/button>/g) ?? []) {
      expect(button.includes('<h1')).toBe(false);
    }
  });

  it('hides the list title row (the other h1) on phones and the phone header from 768px up', () => {
    const phone = css.slice(css.indexOf('@media (max-width: 767px)'));
    expect(list).toContain('className="list-scroll-intro" data-phone-header={phoneHeader ? \'true\' : undefined}');
    expect(phone).toMatch(/\.list-scroll-intro\[data-phone-header='true'\] \{\s*display: none;/);
    expect(list).toContain('!phoneHeader && searchChipText(query)');
    const wide = css.slice(css.lastIndexOf('@media (min-width: 768px)'));
    expect(wide).toMatch(/\.mail-phone-head\s*,/);
  });

  it('hides the Quick views chips from 768px up, where they would render as unstyled buttons', () => {
    // The chips sit beside .mail-phone-head, not inside it, and every .mail-phone-chip rule lives in
    // the max-width: 767px block. Without their own wide-screen hide they showed on desktop as raw
    // InboxUnreadStarredDraftsSent buttons under All/Focused/Other.
    const wide = css.slice(css.lastIndexOf('@media (min-width: 768px)'));
    const hide = wide.match(/([^{}]+)\{\s*display: none;\s*\}/);
    expect(hide).not.toBeNull();
    const selectors = hide![1].split(',').map((selector) => selector.trim());
    expect(selectors).toEqual(['.mail-phone-head', '.mail-phone-chips', '.list-foot-inline']);

    const chipsStart = list.indexOf('<div className="mail-phone-chips"');
    const chipsBlock = list.slice(chipsStart, list.indexOf('</div>', chipsStart));
    expect(chipsStart).toBeGreaterThan(0);
    expect(chipsBlock).toContain('aria-label="Quick views"');
    expect(chipsBlock).toContain('aria-pressed={phoneHeader.activeChip === chip.id}');
    expect(chipsBlock).toContain('phoneHeader.onChip(chip.id)');
  });

  it('keeps every Quick views chip style inside the phone media query only', () => {
    const phoneStart = css.indexOf('@media (max-width: 767px)');
    const phoneEnd = css.indexOf('@media', phoneStart + 1);
    const outside = css.slice(0, phoneStart) + css.slice(phoneEnd);
    const phoneRules = css.slice(phoneStart, phoneEnd);
    expect(phoneRules).toMatch(/\.mail-phone-chip\[aria-pressed='true'\]/);
    expect(outside).not.toMatch(/\.mail-phone-chip\b/);
  });
});
