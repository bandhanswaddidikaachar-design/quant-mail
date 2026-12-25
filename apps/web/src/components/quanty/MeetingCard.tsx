import { useMemo, useState } from 'react';
import { createDraft } from '@/lib/api';
import type { QuantyChatSource, QuantyDetectedEvent } from '@/lib/api-ai';
import { isValidEmail } from '@/lib/api-compose';
import { listContacts, primaryEmail } from '@/lib/api-people';
import type { QuantyDrawerProps } from '../QuantyDrawer';
import { localTimeZone } from '../calendar/cal-utils';
import { usePicker, type QuantyActions } from './useQuantyActions';
import { createReviewedMeeting, draftIdOf, invitationDraft, meetingLabel, meetingWindow } from './workspace';

interface MeetingProps extends Pick<QuantyDrawerProps, 'accountId' | 'onWorkspaceChanged' | 'onNavigateModule' | 'onOpenCompose' | 'onClose' | 'onOpenFolder'> {
  actions: QuantyActions;
  turnId: string;
  suggestion?: QuantyDetectedEvent;
  /** Present for meetings, omitted for standalone dates detected in mail. */
  people?: QuantyChatSource[];
}

type Person = Pick<QuantyChatSource, 'id' | 'title' | 'email'>;

async function findPeople(q: string): Promise<Person[]> {
  const { contacts } = await listContacts({ q, limit: 10 });
  return contacts.filter((c) => c.id && c.displayName).map((c) => ({
    id: c.id, title: c.displayName, email: primaryEmail(c)?.trim(),
  }));
}

export function MeetingCard({
  actions, turnId, suggestion, people, accountId, onWorkspaceChanged, onNavigateModule, onOpenCompose, onClose, onOpenFolder,
}: MeetingProps) {
  const [query, setQuery] = useState('');
  const [person, setPerson] = useState<Person>();
  const [title, setTitle] = useState(suggestion?.title ?? '');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [duration, setDuration] = useState('');
  const [timeZone] = useState(localTimeZone);
  const [saved, setSaved] = useState<Awaited<ReturnType<typeof createReviewedMeeting>>>(null);
  const [invitation, setInvitation] = useState('');
  const [draftId, setDraftId] = useState<string>();
  const [error, setError] = useState('');
  const matches = !query.trim() && people?.length ? people : undefined;
  const search = usePicker(query, findPeople, !!people && !matches && !saved);
  const contacts = matches ?? search.rows;
  const times = useMemo(() => meetingWindow(date, time, duration, timeZone), [date, time, duration, timeZone]);
  const valid = title.trim() && times && (!people || person);
  const busy = actions.pending !== null;
  const working = actions.pending === turnId;

  const validAttendee = Boolean(person?.email && isValidEmail(person.email));

  function confirmEvent() {
    if (!valid || !times || saved) return;
    const reviewed = {
      title: title.trim(),
      ...times,
      ...(validAttendee && person?.email ? { attendees: [{ email: person.email.trim(), name: person.title }], accountId } : {}),
    };
    void actions.run(turnId, async (signal) => {
      setError('');
      const event = await createReviewedMeeting(reviewed);
      signal.throwIfAborted();
      if (!event) throw new Error('Unconfirmed event');
      setSaved(event);
      onWorkspaceChanged?.('calendar');
      if (event.invitationDraftId) {
        setDraftId(event.invitationDraftId);
        onWorkspaceChanged?.('mail');
      } else {
        if (event.invitationDraftError) {
          setError(`The event is saved, but the invitation draft could not be prepared: ${event.invitationDraftError}`);
        }
        if (person) setInvitation(`Hi ${person.title},\n\nCan you join me for ${event.title}?`);
      }
    }, () => setError('Could not confirm the event. Check Calendar before trying again.'));
  }

  const range = saved ?? times;
  const when = useMemo(() => range ? meetingLabel(range) : '', [range]);

  function saveInvitation() {
    const payload = invitationDraft(saved, person?.email, invitation, accountId);
    if (!payload || draftId) return;
    void actions.run(turnId, async (signal) => {
      setError('');
      const draft = await createDraft(payload);
      signal.throwIfAborted();
      const id = draftIdOf(draft);
      if (!id) throw new Error('Unconfirmed draft');
      setDraftId(id);
      onWorkspaceChanged?.('mail');
    }, () => setError('The event is saved. Could not confirm the invitation draft. Check Drafts before retrying.'));
  }

  return (
    <section className="qm-chat-card qm-review" aria-label={people ? 'Meeting review' : 'Calendar suggestion'}>
      <div className="qm-chat-card-label">{people ? 'Meeting' : 'Calendar suggestion'}</div>
      {saved ? (
        <>
          <div role="status" aria-live="polite"><strong>{saved.title}</strong> saved to Calendar. No invitations sent.</div>
          <span>{when}</span>
          <button type="button" className="qm-chat-pill-btn" disabled={!saved.calendarId || busy} onClick={() => {
            onNavigateModule('calendar', {
              kind: 'event', id: saved.id, calendarId: saved.calendarId, start: saved.start, title: saved.title,
            });
            onClose();
          }}>View in Calendar</button>
          {person && (draftId ? (
            <div className="qm-chat-saved-row" role="status">
              Invitation saved to Drafts. Not sent.
              {typeof onOpenCompose === 'function' && (
                <button
                  type="button"
                  className="qm-chat-pill-btn primary"
                  onClick={() => {
                    onOpenCompose({ draftId, ...(accountId ? { accountId } : {}) });
                    onClose();
                  }}
                >
                  Open in composer
                </button>
              )}
              {onOpenFolder && <button type="button" className="qm-chat-pill-btn" onClick={() => { onClose(); onOpenFolder('DRAFTS'); }}>Open Drafts</button>}
            </div>
          ) : person.email && isValidEmail(person.email) ? (
            <>
              <label className="qm-review-field">
                Invitation to {person.email}
                <textarea rows={4} value={invitation} disabled={busy} onChange={(e) => setInvitation(e.target.value)} />
              </label>
              <span className="qm-review-note">Included in the draft: {when}</span>
              <button type="button" className="qm-chat-pill-btn primary" disabled={busy || !invitation.trim()} onClick={saveInvitation}>
                {working ? 'Saving draft…' : 'Create invitation draft'}
              </button>
            </>
          ) : <span className="qm-review-note">This contact has no usable email for an invitation.</span>)}
        </>
      ) : (
        <>
          {people && (
            <>
              <label className="qm-review-field">
                Choose a contact
                <input type="search" placeholder="Search People" value={query} maxLength={120} disabled={busy}
                  onChange={(e) => { setQuery(e.target.value); setPerson(undefined); }} />
              </label>
              {search.failed ? (
                <div role="alert">Could not load contacts. <button type="button" className="qm-chat-pill-btn" onClick={search.retry}>Retry</button></div>
              ) : !contacts.length ? (
                <span role="status">{search.loading ? 'Looking up contacts…' : 'No matches. Search by name or email.'}</span>
              ) : (
                <div className="qm-review-options" role="radiogroup" aria-label="Meeting contact">
                  {contacts.map((contact) => (
                    <label key={contact.id} className="qm-review-option">
                      <input type="radio" name={`person-${turnId}`} checked={person?.id === contact.id} disabled={busy}
                        onChange={() => setPerson(contact)} />
                      <span><strong>{contact.title}</strong><small>{contact.email || 'No email address'}</small></span>
                    </label>
                  ))}
                </div>
              )}
            </>
          )}
          <label className="qm-review-field">Title
            <input value={title} maxLength={300} required disabled={busy} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="qm-review-field">Local date
            <input type="date" value={date} required disabled={busy} onChange={(e) => setDate(e.target.value)} />
          </label>
          <div className="qm-review-times">
            <label className="qm-review-field">Start time
              <input type="time" value={time} required disabled={busy} onChange={(e) => setTime(e.target.value)} />
            </label>
            <label className="qm-review-field">Minutes
              <input type="number" min="1" max="1440" step="1" value={duration} required disabled={busy}
                onChange={(e) => setDuration(e.target.value)} />
            </label>
          </div>
          <span className="qm-review-note">
            {when || timeZone} · {validAttendee
              ? 'Saves to Calendar and prepares an editable invitation draft. Nothing is sent automatically.'
              : 'Only on your calendar. No invitations will be sent.'}
          </span>
          {date && time && duration && !times && <span role="alert">Choose a valid local time and a duration of 1–1,440 minutes.</span>}
          <button type="button" className="qm-chat-pill-btn primary" disabled={busy || !valid} onClick={confirmEvent}>
            {working ? 'Saving…' : 'Save to Calendar'}
          </button>
        </>
      )}
      {error && <div role="alert" className="qm-quanty-error">{error}</div>}
    </section>
  );
}
