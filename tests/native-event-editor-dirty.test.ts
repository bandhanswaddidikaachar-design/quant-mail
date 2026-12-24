import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { eventDraftSnapshot } from '../apps/mobile/src/lib/event-editor-draft.js';

const editorSource = readFileSync(new URL('../apps/mobile/src/screens/EventEditorScreen.tsx', import.meta.url), 'utf8').replace(
  /\r\n/g,
  '\n'
);

const baseDate = new Date(2026, 11, 23, 9, 0, 0);
const baseEnd = new Date(2026, 11, 23, 10, 0, 0);

const baseDraft = {
  title: 'Design review',
  allDay: false,
  start: baseDate,
  end: baseEnd,
  recurrence: null,
  location: 'Room 4',
  attendees: [
    { email: 'ada@example.com', name: 'Ada', type: 'required' as const, response: 'none' as const },
  ],
  meetingUrl: null,
  reminder: 15,
  showAs: 'busy' as const,
  calendarId: 'cal-1',
  description: '',
  personQuery: '',
};

describe('eventDraftSnapshot: changed-only dirty detection', () => {
  it('treats whitespace, recurrence day order and optional defaults as unchanged', () => {
    const original = eventDraftSnapshot(baseDraft);
    expect(
      eventDraftSnapshot({
        ...baseDraft,
        title: '  Design review  ',
        location: ' Room 4 ',
        attendees: [
          { email: ' ADA@EXAMPLE.COM ', name: ' Ada ', type: 'required', response: 'none' },
        ],
      })
    ).toBe(original);
    expect(
      eventDraftSnapshot({
        ...baseDraft,
        recurrence: { freq: 'WEEKLY', interval: 1, byDay: ['WE', 'MO'] },
        description: '   ',
      })
    ).toBe(
      eventDraftSnapshot({
        ...baseDraft,
        recurrence: { freq: 'WEEKLY', interval: 1, byDay: ['MO', 'WE'] },
        description: '',
      })
    );
    expect(eventDraftSnapshot({ ...baseDraft, reminder: undefined, showAs: undefined, calendarId: undefined })).toBe(
      eventDraftSnapshot({ ...baseDraft, reminder: 15, showAs: 'busy', calendarId: null })
    );
  });

  it('detects real changes in every editable field, including non-title fields', () => {
    const original = eventDraftSnapshot(baseDraft);
    const changes = [
      { title: 'Design review 2' },
      { allDay: true },
      { start: new Date(baseDate.getTime() + 30 * 60 * 1000) },
      { end: new Date(baseEnd.getTime() + 30 * 60 * 1000) },
      { recurrence: { freq: 'DAILY' as const, interval: 1 } },
      { location: 'Room 5' },
      { attendees: [] },
      { attendees: [{ email: 'grace@example.com', name: 'Grace', type: 'optional' as const, response: 'accepted' as const }] },
      { meetingUrl: 'https://meet.example.com/abc' },
      { reminder: null },
      { showAs: 'free' as const },
      { calendarId: 'cal-2' },
      { description: 'Bring prototypes' },
      { personQuery: 'grace@example.com' },
    ];
    for (const change of changes) {
      expect(eventDraftSnapshot({ ...baseDraft, ...change }), JSON.stringify(change)).not.toBe(original);
    }
  });

  it('ignores empty prefill params on create and detects any added field', () => {
    const blank = eventDraftSnapshot({
      title: '',
      allDay: false,
      start: baseDate,
      end: baseEnd,
      recurrence: null,
      location: '',
      attendees: [],
      meetingUrl: null,
      reminder: 15,
      showAs: 'busy',
      calendarId: 'cal-1',
      description: '',
      personQuery: '',
    });
    expect(eventDraftSnapshot({ ...baseDraft, title: '', location: '', attendees: [], description: '' })).toBe(blank);
    expect(eventDraftSnapshot({ ...baseDraft, title: '   ', location: '', attendees: [] })).toBe(blank);
    expect(eventDraftSnapshot({ ...baseDraft, title: 'Call', location: '', attendees: [] })).not.toBe(blank);
  });

  it('wires the snapshot baseline and React Navigation v6 prevent-remove guard in EventEditorScreen', () => {
    expect(editorSource).toContain("import { UNSTABLE_usePreventRemove } from '@react-navigation/native';");
    expect(editorSource).toContain("import { eventDraftSnapshot } from '../lib/event-editor-draft';");
    expect(editorSource).toContain('const [baseline, setBaseline] = useState<string | null>(null);');
    expect(editorSource).toContain('dirtyRef.current = hasUnsavedChanges;');
    expect(editorSource).toContain('UNSTABLE_usePreventRemove(!allowLeave && (hasUnsavedChanges || saving)');
    expect(editorSource).toContain("onBack={requestClose}");
    expect(editorSource).toContain("'Discard changes?'");
    expect(editorSource).toContain("'Your changes to this event will be lost.'");
    expect(editorSource).toContain("text: 'Discard'");
    expect(editorSource).toContain("text: 'Keep editing'");
    expect(editorSource).toContain('finishLeave();');
    expect(editorSource).not.toContain('!title.trim() && !isEdit');
  });
});
