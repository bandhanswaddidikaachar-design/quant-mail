'use client';

import { CalendarPlus, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createEvent } from '@/lib/api-calendar';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import {
  DURATION_CHOICES,
  buildCalendarInput,
  calendarDraftFromDetected,
  eventDescription,
  persistCalendarEvent,
  type CalendarDraft,
  type DetectedEventLike,
} from '@/lib/thread-reader';
import { localTimeZone } from './calendar/cal-utils';

export interface AddToCalendarResult {
  saved: boolean;
  title?: string;
}

interface AddToCalendarDialogProps {
  event: DetectedEventLike;
  threadSubject: string;
  /** Called once with `saved: true` after the Calendar API returned the stored event, else `saved: false`. */
  onClose: (result: AddToCalendarResult) => void;
}

/**
 * Review step for a date the assistant found in an email. Nothing is written until the reader
 * presses Save, and the parent only learns `saved: true` after the server confirmed the event.
 */
export default function AddToCalendarDialog({ event, threadSubject, onClose }: AddToCalendarDialogProps) {
  const uid = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef(false);
  const [timeZone] = useState(localTimeZone);
  const [draft, setDraft] = useState<CalendarDraft>(() => calendarDraftFromDetected(event, localTimeZone()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const noDateFound = !draft.date;

  const cancel = () => {
    if (!busyRef.current) onClose({ saved: false });
  };
  useDialogFocus(panelRef, cancel, 'input');

  const patch = (next: Partial<CalendarDraft>) => {
    setDraft((prev) => ({ ...prev, ...next }));
    setError('');
  };

  const save = async () => {
    if (busyRef.current) return;
    const built = buildCalendarInput(draft, timeZone, eventDescription({ threadSubject, dateHint: event.dateHint }));
    if (!built.ok) {
      setError(built.error);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError('');
    const result = await persistCalendarEvent(built.input, createEvent);
    busyRef.current = false;
    if (result.ok) {
      onClose({ saved: true, title: built.input.title });
      return;
    }
    setBusy(false);
    setError(result.error);
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="overlay qm-cal-overlay"
      role="presentation"
      onMouseDown={(e) => e.target === e.currentTarget && cancel()}
      // Keep single-key mail shortcuts (e, #, j, k) from acting on the thread behind the dialog.
      // Escape and Tab are handled by useDialogFocus in the capture phase.
      onKeyDown={(e) => {
        if (e.key !== 'Escape' && e.key !== 'Tab') e.stopPropagation();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="modal narrow"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${uid}-title`}
        aria-describedby={`${uid}-note`}
      >
        <div className="modal-head">
          <CalendarPlus size={16} aria-hidden />
          <h2 className="modal-title" id={`${uid}-title`}>
            Add to Calendar
          </h2>
          <button type="button" className="btn ghost" onClick={cancel} aria-label="Close" disabled={busy}>
            <X size={14} aria-hidden />
          </button>
        </div>
        <form
          className="modal-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="modal-body">
            <p id={`${uid}-note`} className="qm-cal-note">
              {event.dateHint ? `Date mentioned in the email: ${event.dateHint}. ` : ''}
              {noDateFound
                ? 'No exact date was found, so choose one. '
                : 'Check the details before saving. '}
              Only your calendar is changed; no invitations are sent.
            </p>
            <div className="field">
              <label htmlFor={`${uid}-t`}>Title</label>
              <input
                id={`${uid}-t`}
                className="input"
                value={draft.title}
                maxLength={255}
                required
                disabled={busy}
                onChange={(e) => patch({ title: e.target.value })}
              />
            </div>
            <div className="form-grid">
              <div className="field">
                <label htmlFor={`${uid}-d`}>Date</label>
                <input
                  id={`${uid}-d`}
                  className="input"
                  type="date"
                  value={draft.date}
                  required
                  disabled={busy}
                  aria-invalid={Boolean(error) && !draft.date}
                  onChange={(e) => patch({ date: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor={`${uid}-s`}>Start time</label>
                <input
                  id={`${uid}-s`}
                  className="input"
                  type="time"
                  value={draft.time}
                  disabled={busy || draft.allDay}
                  onChange={(e) => patch({ time: e.target.value })}
                />
              </div>
            </div>
            <div className="form-grid">
              <div className="field">
                <label htmlFor={`${uid}-l`}>Length</label>
                <select
                  id={`${uid}-l`}
                  className="select"
                  value={draft.durationMinutes}
                  disabled={busy || draft.allDay}
                  onChange={(e) => patch({ durationMinutes: Number(e.target.value) })}
                >
                  {DURATION_CHOICES.map((minutes) => (
                    <option key={minutes} value={minutes}>
                      {minutes < 60 ? `${minutes} minutes` : minutes === 60 ? '1 hour' : `${minutes / 60} hours`}
                    </option>
                  ))}
                </select>
              </div>
              <label className="qm-cal-allday">
                <input
                  type="checkbox"
                  checked={draft.allDay}
                  disabled={busy}
                  onChange={(e) => patch({ allDay: e.target.checked })}
                />
                All day
              </label>
            </div>
            <span className="qm-cal-zone">Time zone: {timeZone}</span>
            {error ? (
              <div role="alert" className="qm-cal-error">
                {error}
              </div>
            ) : null}
          </div>
          <div className="modal-foot">
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? <span className="spinner" aria-hidden /> : null}
              {busy ? 'Saving' : 'Save to Calendar'}
            </button>
            <span className="act-spacer" />
            <button type="button" className="btn ghost" onClick={cancel} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
