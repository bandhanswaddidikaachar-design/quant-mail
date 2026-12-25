import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { draftComposeParams, quantyNavigation } from '../apps/mobile/src/lib/quanty-navigation.js';

describe('native Quanty routes', () => {
  it.each(['Mail', 'ThreadDetail'] as const)('opens real detail routes and preserves the composer payload from %s', (screen) => {
    const navigate = vi.fn();
    const close = vi.fn();
    const origin = screen === 'Mail' ? { screen, navigate, subjectFor: () => 'Subject' } : { screen, navigate, threadId: 'a' };
    const routes = quantyNavigation(origin, close, 'mailbox');
    expect(routes.accountId).toBe('mailbox');
    routes.onOpenThread('b');
    routes.onOpenEvent('meeting', '2026-12-23T16:00:00Z');
    routes.onOpenFile('file');
    routes.onOpenPerson('contact');
    const reply = {
      threadId: 'b', accountId: 'mailbox', inReplyTo: 'message', references: ['previous', 'message'],
      fileIds: ['file'], to: ['to@example.test'], cc: ['cc@example.test'], subject: 'Re: Subject', body: '',
    };
    routes.onOpenCompose(reply);
    expect(navigate.mock.calls).toEqual([
      ['ThreadDetail', { threadId: 'b', subject: screen === 'Mail' ? 'Subject' : '' }],
      ['EventDetail', { eventId: 'meeting', occurrenceStart: '2026-12-23T16:00:00Z' }],
      ['FileViewer', { fileId: 'file' }], ['ContactDetail', { contactId: 'contact' }], ['Compose', reply],
    ]);
    expect(close).toHaveBeenCalledTimes(5);
  });

  it('routes searches and settings through the proper navigator and avoids reopening the current thread', () => {
    const navigate = vi.fn();
    const close = vi.fn();
    const mail = quantyNavigation({ screen: 'Mail', navigate, subjectFor: () => undefined }, close);
    const thread = quantyNavigation({ screen: 'ThreadDetail', navigate, threadId: 'a' }, close);
    mail.onOpenSearch('agenda');
    mail.onOpenSettings();
    thread.onOpenThread('a');
    thread.onApplySearch('agenda');
    thread.onOpenSettings();
    expect(navigate.mock.calls).toEqual([
      ['Search', { query: 'agenda' }], ['Settings'],
      ['MainTabs', { screen: 'Search', params: { query: 'agenda' } }], ['MainTabs', { screen: 'Settings' }],
    ]);
    expect(close).toHaveBeenCalledTimes(5);
  });

  it('openDraft passes only draftId and accountId without copying list fields', () => {
    const staleDraft = {
      draftId: 'draft-42',
      accountId: 'acc-7',
      ownerId: 'owner-1',
      from: 'me@example.test',
      to: ['someone@example.test'],
      cc: ['copy@example.test'],
      bcc: [],
      subject: 'Stale subject from list',
      body: 'Stale body from list',
      threadId: 'thread-9',
      inReplyTo: '<msg-1>',
      references: ['<msg-1>'],
      updatedAt: '2026-12-24T00:00:00Z',
    };
    const params = draftComposeParams(staleDraft);
    expect(params).toEqual({ draftId: 'draft-42', accountId: 'acc-7' });
    expect(Object.keys(params).sort()).toEqual(['accountId', 'draftId']);

    const inbox = readFileSync(new URL('../apps/mobile/src/screens/InboxScreen.tsx', import.meta.url), 'utf8');
    expect(inbox).toContain("navigation.navigate('Compose', draftComposeParams(draft));");
  });

  it('removes the dead legacy inline screens from navigation/index.tsx', () => {
    const nav = readFileSync(new URL('../apps/mobile/src/navigation/index.tsx', import.meta.url), 'utf8');
    expect(nav).not.toMatch(/\bexport function (MailScreen|SearchScreen|ThreadDetailScreen|ComposeScreen)\b/);
    expect(nav).toContain('component={InboxRoute}');
    expect(nav).toContain('component={ThreadRoute}');
    expect(nav).toContain('component={ComposeRoute}');
    expect(nav).toContain('component={AccountConnectScreen}');
  });
});
