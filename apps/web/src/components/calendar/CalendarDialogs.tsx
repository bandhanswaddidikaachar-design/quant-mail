'use client';

/** Share dialog (PUT shares) and the mobile agenda list + day strip. */
import { useMemo, useState } from 'react';
import { Plus, Repeat, Trash2, Video } from 'lucide-react';
import {
  describeCalendarError,
  isValidEmail,
  type Calendar,
  type CalendarShare,
  type EventOccurrence,
  type SharePermission,
} from '@/lib/api-calendar';
import {
  addDays,
  colorVar,
  dayKey,
  fmtDate,
  fmtTime,
  isAllDayRow,
  isRecurring,
  occurrenceSpan,
  overlapsDay,
  sameDay,
  startOfWeek,
  weekdayNarrow,
} from './cal-utils';
import { Modal } from './cal-ui';

interface ShareDialogProps {
  calendars: Calendar[];
  initialId: string;
  ownerEmail: string;
  onClose: () => void;
  onSave: (cal: Calendar, shares: CalendarShare[]) => Promise<void>;
}

export function ShareDialog({ calendars, initialId, ownerEmail, onClose, onSave }: ShareDialogProps) {
  const [calId, setCalId] = useState(initialId);
  const cal = calendars.find((c) => c.id === calId) ?? calendars[0];
  const [sharesById, setSharesById] = useState<Record<string, CalendarShare[]>>({});
  const shares = cal ? (sharesById[cal.id] ?? cal.shares ?? []) : [];
  const [email, setEmail] = useState('');
  const [perm, setPerm] = useState<SharePermission>('view');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!cal) return null;
  const setShares = (next: CalendarShare[]) => setSharesById((m) => ({ ...m, [cal.id]: next }));

  const add = () => {
    const e = email.trim();
    if (!isValidEmail(e)) {
      setError('Enter a valid email address.');
      return;
    }
    if (e.toLowerCase() === ownerEmail.trim().toLowerCase()) {
      setError('You already own this calendar.');
      return;
    }
    if (shares.some((s) => s.email.toLowerCase() === e.toLowerCase())) {
      setError('That person already has access.');
      return;
    }
    if (shares.length >= 100) {
      setError('A calendar can be shared with up to 100 people.');
      return;
    }
    setShares([...shares, { email: e, permission: perm }]);
    setEmail('');
    setError(null);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(cal, shares);
      onClose();
    } catch (e) {
      setError(describeCalendarError(e));
      setSaving(false);
    }
  };

  return (
    <Modal
      title="Sharing and permissions"
      onClose={onClose}
      className="md"
      footer={
        <>
          <button type="button" className="qm-cal-btn" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="button" className="qm-cal-btn primary" onClick={() => void save()} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="qm-cal-form">
        <label className="qm-cal-field">
          <span>Calendar</span>
          <select value={cal.id} onChange={(e) => setCalId(e.target.value)}>
            {calendars.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <form
          className="qm-cal-inline"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <input
            data-autofocus
            type="email"
            placeholder="Enter an email address"
            aria-label="Email address"
            value={email}
            maxLength={254}
            onChange={(e) => {
              setEmail(e.target.value);
              setError(null);
            }}
            className="qm-cal-grow"
          />
          <select aria-label="Permission" value={perm} onChange={(e) => setPerm(e.target.value as SharePermission)}>
            <option value="view">Can view all details</option>
            <option value="edit">Can edit</option>
          </select>
          <button type="submit" className="qm-cal-btn">
            Share
          </button>
        </form>
        {error ? (
          <p className="qm-cal-form-error" role="alert">
            {error}
          </p>
        ) : null}
        <ul className="qm-cal-share-list">
          <li>
            <span className="qm-cal-avatar" aria-hidden>
              {ownerEmail.slice(0, 1).toUpperCase()}
            </span>
            <span className="qm-cal-grow qm-cal-wrap">{ownerEmail}</span>
            <span className="qm-cal-muted">Owner</span>
          </li>
          {shares.map((s) => (
            <li key={s.email}>
              <span className="qm-cal-avatar" aria-hidden>
                {s.email.slice(0, 1).toUpperCase()}
              </span>
              <span className="qm-cal-grow qm-cal-wrap">{s.email}</span>
              <select
                aria-label={`Permission for ${s.email}`}
                value={s.permission}
                onChange={(e) => setShares(shares.map((x) => (x.email === s.email ? { ...x, permission: e.target.value as SharePermission } : x)))}
              >
                <option value="view">Can view</option>
                <option value="edit">Can edit</option>
              </select>
              <button type="button" className="qm-cal-icon-btn sm" aria-label={`Stop sharing with ${s.email}`} onClick={() => setShares(shares.filter((x) => x.email !== s.email))}>
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
        {!shares.length ? <p className="qm-cal-muted">This calendar isn&rsquo;t shared with anyone.</p> : null}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Mobile agenda                                                       */
/* ------------------------------------------------------------------ */

interface AgendaProps {
  anchor: Date;
  days: Date[];
  occurrences: EventOccurrence[];
  weekStart: number;
  now: Date;
  onPickDay: (d: Date) => void;
  onOpen: (occ: EventOccurrence, anchor: DOMRect) => void;
  onCreateDay: (d: Date) => void;
  onScrollTop?: (scrollTop: number, maxScrollTop?: number) => void;
}

export function DayStrip({ anchor, weekStart, now, busy, onPick }: { anchor: Date; weekStart: number; now: Date; busy: Set<string>; onPick: (d: Date) => void }) {
  const first = startOfWeek(anchor, weekStart);
  const days = Array.from({ length: 7 }, (_, i) => addDays(first, i));
  return (
    <div className="qm-cal-strip" role="tablist" aria-label="Days">
      {days.map((d) => (
        <button
          key={dayKey(d)}
          type="button"
          role="tab"
          aria-selected={sameDay(d, anchor)}
          className={`qm-cal-strip-day ${sameDay(d, anchor) ? 'sel' : ''} ${sameDay(d, now) ? 'today' : ''}`}
          onClick={() => onPick(d)}
        >
          <span className="dow">{weekdayNarrow(d.getDay())}</span>
          <span className="num">{d.getDate()}</span>
          <span className={`dot ${busy.has(dayKey(d)) ? 'on' : ''}`} aria-hidden />
        </button>
      ))}
    </div>
  );
}

export function AgendaList({ anchor, days, occurrences, weekStart, now, onPickDay, onOpen, onCreateDay, onScrollTop }: AgendaProps) {
  const groups = useMemo(
    () =>
      days.map((d) => ({
        day: d,
        items: occurrences
          .map((occ) => ({ occ, span: occurrenceSpan(occ) }))
          .filter((x) => overlapsDay(x.span, d))
          .sort((a, b) => Number(isAllDayRow(b.span)) - Number(isAllDayRow(a.span)) || a.span.start.getTime() - b.span.start.getTime()),
      })),
    [days, occurrences],
  );
  const busy = useMemo(() => new Set(groups.filter((g) => g.items.length).map((g) => dayKey(g.day))), [groups]);
  // Empty days are noise in an agenda. Keep today and the picked day so there is always a
  // place to add an event; the day strip above still shows every day of the range.
  const visible = useMemo(
    () => groups.filter((g) => g.items.length || sameDay(g.day, now) || sameDay(g.day, anchor)),
    [groups, now, anchor],
  );
  const rangeEmpty = busy.size === 0;

  return (
    <div className="qm-cal-agenda">
      <DayStrip anchor={anchor} weekStart={weekStart} now={now} busy={busy} onPick={onPickDay} />
      <div className="qm-cal-agenda-scroll" onScroll={(event) => {
        const el = event.currentTarget;
        onScrollTop?.(el.scrollTop, el.scrollHeight - el.clientHeight);
      }}>
        {visible.map(({ day, items }, index) => (
          <section key={dayKey(day)} className="qm-cal-agenda-day" aria-label={fmtDate(day, { weekday: 'long', month: 'long', day: 'numeric' })}>
            <header className={sameDay(day, now) ? 'today' : ''}>
              <span>
                {sameDay(day, now) ? 'Today · ' : sameDay(day, addDays(now, 1)) ? 'Tomorrow · ' : ''}
                {fmtDate(day, { weekday: 'long', month: 'long', day: 'numeric' })}
              </span>
              <button type="button" className="qm-cal-icon-btn sm" aria-label="New event on this day" onClick={() => onCreateDay(day)}>
                <Plus size={16} />
              </button>
            </header>
            {items.length ? (
              <ul>
                {items.map(({ occ, span }) => {
                  const allDay = isAllDayRow(span);
                  return (
                    <li key={occ.occurrenceId}>
                      <button type="button" className="qm-cal-agenda-item" style={{ ['--qm-cal-c' as string]: colorVar(occ.color) }} onClick={(e) => onOpen(occ, e.currentTarget.getBoundingClientRect())}>
                        <span className="qm-cal-agenda-time">
                          {allDay ? (
                            'All day'
                          ) : (
                            <>
                              <span>{sameDay(span.start, day) ? fmtTime(span.start) : 'Cont.'}</span>
                              <span className="qm-cal-muted">{sameDay(span.end, day) ? fmtTime(span.end) : ''}</span>
                            </>
                          )}
                        </span>
                        <span className="qm-cal-agenda-bar" aria-hidden />
                        <span className="qm-cal-agenda-body">
                          <span className="qm-cal-agenda-title">
                            {occ.title || '(No title)'}
                            {isRecurring(occ) ? <Repeat size={12} aria-label="Recurring" /> : null}
                            {occ.onlineMeetingUrl ? <Video size={12} aria-label="Online meeting" /> : null}
                          </span>
                          {occ.location ? <span className="qm-cal-muted">{occ.location}</span> : null}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : rangeEmpty ? (
              // Shown once, under the first day header, so the date stays at the top of the list.
              index === 0 ? <p className="qm-cal-agenda-empty">Nothing scheduled in this range.</p> : null
            ) : (
              <p className="qm-cal-agenda-empty">No events</p>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
