import { describe, expect, it } from 'vitest';
import { cleanupSelection, invitationDraft, meetingLabel, meetingWindow, savedMeeting, SETTINGS, SHORTCUTS } from './workspace';

describe('Quanty shortcut and review contracts', () => {
  it('maps the four visible shortcuts to explicit, distinct turn intents', () => {
    expect(SHORTCUTS.map(({ label, intent }) => [label, intent])).toEqual([
      ['Today', 'today'], ['Clean up inbox', 'cleanup'], ['Meeting with…', 'meeting'], ['Reply with file', 'reply-file'],
    ]);
    expect(SHORTCUTS.every(({ prompt }) => prompt.trim().length > 0 && prompt.length <= 4000)).toBe(true);
    expect(SETTINGS.map(([page]) => page)).toEqual(['general-quanty-mcp', 'account-accounts', 'general-appearance', 'mail-swipe']);
  });

  it('enables archive only for a nonempty, distinct subset of the current preview', () => {
    const rows = ['one', 'two', 'three'].map((threadId) => ({ threadId, subject: 'Review', sender: 'Newsletter', lastMessageAt: '2027-01-01T00:00:00Z' }));
    expect(cleanupSelection(undefined, rows, ['one'])).toBeNull();
    for (const selected of [[], ['one', 'one'], ['one', 'unknown'], ['']]) {
      expect(cleanupSelection('preview', rows, selected)).toBeNull();
    }
    expect(cleanupSelection('preview', rows, ['three', 'one'])).toEqual({ approvalId: 'preview', threadIds: ['three', 'one'] });
  });

  it('requires a saved event, a selected email and nonempty edited invitation', () => {
    const event = savedMeeting({ id: 'saved' }, { title: 'Review', ...meetingWindow('2027-02-01', '11:00', '30', 'UTC')! });
    expect(invitationDraft(null, 'contact@example.test', 'Hello')).toBeNull();
    expect(invitationDraft(event, undefined, 'Hello')).toBeNull();
    expect(invitationDraft(event, 'invalid', 'Hello')).toBeNull();
    expect(invitationDraft(event, 'contact@example.test', '  ')).toBeNull();
  });

  it('addresses only the selected person and includes the confirmed range and zone, not an inferred time', () => {
    const reviewed = { title: 'Review', ...meetingWindow('2027-02-01', '11:00', '30', 'Asia/Kolkata')! };
    const event = savedMeeting({ ...reviewed, id: 'saved', calendarId: 'calendar' }, reviewed)!;
    const label = meetingLabel(event);
    expect(label).toContain('Asia/Kolkata');
    expect(label).toContain('11:00');
    expect(label).toContain('11:30');
    expect(invitationDraft(event, 'contact@example.test', 'Edited message', 'work')).toEqual({
      accountId: 'work', to: ['contact@example.test'], subject: 'Invitation: Review', body: `Edited message\n\n${label}`,
    });
  });
});
