'use client';

/**
 * Calendar module (QuantMail suite). Root class: .qm-cal (styles/calendar.css).
 * Desktop: ribbon + left pane (mini month, My calendars) + time grid / month view.
 * Mobile (< 768px): day strip + agenda list, Day / 3-day / Month, "+" FAB.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  CalendarPlus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Filter,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Share2,
  Video,
  X,
} from 'lucide-react';
import type { SuiteAppProps } from '@/lib/app-shell';
import { createScrollChromeState, stepScrollChrome } from '@/lib/scroll-chrome';
import {
  DEFAULT_CALENDAR_PREFS,
  createCalendar,
  createEvent,
  deleteCalendar,
  deleteEvent,
  describeCalendarError,
  getCalendarPrefs,
  getEvent,
  listCalendars,
  listEvents,
  patchCalendar,
  patchEvent,
  putCalendarShares,
  respondToEvent,
  type Attendee,
  type Calendar,
  type CalendarEvent,
  type CalendarPrefs,
  type EditScope,
  type EventInput,
  type EventOccurrence,
} from '@/lib/api-calendar';
import {
  addDays,
  addMinutes,
  attendeeAddresses,
  dayKey,
  fmtEventWhen,
  fmtRangeTitle,
  isRecurring,
  localTimeZone,
  nextHalfHour,
  occurrenceSpan,
  sameDay,
  shiftAnchor,
  startOfDay,
  visibleDays,
  type DesktopView,
  type MobileView,
  type ViewKey,
} from './cal-utils';
import { calendarChromeLocked } from './cal-chrome';
import { calendarSearchSource, emptyHintAction, pillQueryText } from './cal-search';
import { rebaseOnEpoch } from './cal-epoch';
import { Menu, Modal, useMediaQuery, useOutsideClose, usePopoverPosition } from './cal-ui';
import { CalendarList, MiniMonth } from './CalendarSidebar';
import { TimeGrid } from './TimeGrid';
import { MonthView } from './MonthView';
import { EventPeek } from './EventPeek';
import { EventEditor, type EditorDraft } from './EventEditor';
import { AgendaList, ShareDialog } from './CalendarDialogs';

type LoadState = 'loading' | 'ready' | 'error';

interface Filters {
  hideDeclined: boolean;
  meetingsOnly: boolean;
  hideFree: boolean;
}

const DEFAULT_FILTERS: Filters = { hideDeclined: false, meetingsOnly: false, hideFree: false };

type ScopePrompt = {
  action: 'move' | 'edit' | 'delete';
  occ: EventOccurrence;
  run: (scope: EditScope) => void;
};

type QuickDraft = { start: Date; end: Date; isAllDay: boolean; anchor: DOMRect };

const DESKTOP_VIEWS: { key: DesktopView; label: string; hint: string }[] = [
  { key: 'day', label: 'Day', hint: '1' },
  { key: 'workweek', label: 'Work week', hint: '2' },
  { key: 'week', label: 'Week', hint: '3' },
  { key: 'month', label: 'Month', hint: '4' },
];

const MOBILE_VIEWS: { key: MobileView; label: string }[] = [
  { key: 'agenda', label: 'Agenda' },
  { key: 'day', label: 'Day' },
  { key: '3day', label: '3 day' },
  { key: 'month', label: 'Month' },
];

function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function allDayIso(d: Date): string {
  return `${dayKey(d)}T00:00:00.000Z`;
}

/** Quick-create popover shown after clicking an empty slot. */
function QuickCreate({
  draft,
  calendars,
  defaultCalendarId,
  onClose,
  onSave,
  onMore,
}: {
  draft: QuickDraft;
  calendars: Calendar[];
  defaultCalendarId: string;
  onClose: () => void;
  onSave: (title: string, calendarId: string) => Promise<void>;
  onMore: (title: string, calendarId: string) => void;
}) {
  const ref = useRef<HTMLFormElement>(null);
  useOutsideClose(ref, true, onClose);
  const style = usePopoverPosition(draft.anchor, ref);
  const [title, setTitle] = useState('');
  const [calendarId, setCalendarId] = useState(defaultCalendarId);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const span = { start: draft.start, end: draft.end, allDay: draft.isAllDay };
  return (
    <form
      ref={ref}
      className="qm-cal-peek qm-cal-quick"
      style={style}
      role="dialog"
      aria-label="New event"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        try {
          await onSave(title, calendarId);
        } catch (cause) {
          setErr(describeCalendarError(cause));
          setBusy(false);
        }
      }}
    >
      <input
        autoFocus
        className="qm-cal-title-input"
        placeholder="Add a title"
        aria-label="Title"
        maxLength={300}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <p className="qm-cal-muted">{fmtEventWhen(span)}</p>
      {calendars.length > 1 ? (
        <select aria-label="Calendar" value={calendarId} onChange={(e) => setCalendarId(e.target.value)}>
          {calendars.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      ) : null}
      {err ? (
        <p className="qm-cal-form-error" role="alert">
          {err}
        </p>
      ) : null}
      <div className="qm-cal-quick-actions">
        <button type="button" className="qm-cal-btn" onClick={() => onMore(title, calendarId)}>
          More options
        </button>
        <button type="submit" className="qm-cal-btn primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}

function ScopeDialog({ prompt, onClose }: { prompt: ScopePrompt; onClose: () => void }) {
  const [scope, setScope] = useState<EditScope>('this');
  const verb = prompt.action === 'delete' ? 'Delete' : prompt.action === 'move' ? 'Move' : 'Edit';
  return (
    <Modal
      title={`${verb} recurring event`}
      onClose={onClose}
      className="sm"
      footer={
        <>
          <button type="button" className="qm-cal-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            data-autofocus
            className={`qm-cal-btn ${prompt.action === 'delete' ? 'danger' : 'primary'}`}
            onClick={() => {
              onClose();
              prompt.run(scope);
            }}
          >
            {verb}
          </button>
        </>
      }
    >
      <p>
        &ldquo;{prompt.occ.title || '(No title)'}&rdquo; is part of a series.
      </p>
      <div className="qm-cal-radios" role="radiogroup">
        <label>
          <input type="radio" name="qm-cal-scope" checked={scope === 'this'} onChange={() => setScope('this')} />
          This event
        </label>
        <label>
          <input type="radio" name="qm-cal-scope" checked={scope === 'all'} onChange={() => setScope('all')} />
          All events in the series
        </label>
      </div>
    </Modal>
  );
}

function ConfirmDialog({
  title,
  body,
  confirm,
  onConfirm,
  onClose,
}: {
  title: string;
  body: string;
  confirm: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      className="sm"
      footer={
        <>
          <button type="button" className="qm-cal-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            data-autofocus
            className="qm-cal-btn danger"
            onClick={() => {
              onClose();
              onConfirm();
            }}
          >
            {confirm}
          </button>
        </>
      }
    >
      <p>{body}</p>
    </Modal>
  );
}

export default function CalendarApp({ ownerEmail, onCompose, onNotify, target, onTargetHandled, onChromeHiddenChange, refreshToken, phoneLead, searchQuery, chromeEpoch }: SuiteAppProps) {
  const isMobile = useMediaQuery('(max-width: 767px)');
  // With web-4's pill mounted, the pill's text is the phone search; the in-module field is then hidden.
  const searchSource = calendarSearchSource({ isMobile, searchQuery });
  const notify = useCallback(
    (message: string, kind?: 'info' | 'ok' | 'error') => {
      if (onNotify) onNotify(message, kind);
    },
    [onNotify],
  );

  const [prefs, setPrefs] = useState<CalendarPrefs>(DEFAULT_CALENDAR_PREFS);
  const [view, setView] = useState<DesktopView>('week');
  const [mobileView, setMobileView] = useState<MobileView>('agenda');
  const [anchor, setAnchor] = useState(() => startOfDay(new Date()));
  const [now, setNow] = useState(() => new Date());

  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [calState, setCalState] = useState<LoadState>('loading');
  const [calError, setCalError] = useState<string | null>(null);
  const [calNonce, setCalNonce] = useState(0);

  const [events, setEvents] = useState<EventOccurrence[]>([]);
  const [evState, setEvState] = useState<LoadState>('loading');
  const [evError, setEvError] = useState<string | null>(null);
  const [evNonce, setEvNonce] = useState(0);

  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const scrollChromeRef = useRef(createScrollChromeState());
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [filterOpen, setFilterOpen] = useState(false);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const filterBtn = useRef<HTMLButtonElement>(null);
  const newMenuBtn = useRef<HTMLButtonElement>(null);
  const [paneOpen, setPaneOpen] = useState(true);

  const [peek, setPeek] = useState<{ occ: EventOccurrence; anchor: DOMRect } | null>(null);
  const [quick, setQuick] = useState<QuickDraft | null>(null);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [scopePrompt, setScopePrompt] = useState<ScopePrompt | null>(null);
  const [shareFor, setShareFor] = useState<string | null>(null);
  const [confirmDeleteCal, setConfirmDeleteCal] = useState<Calendar | null>(null);
  const [busy, setBusy] = useState(false);

  const effectiveView: ViewKey = isMobile ? mobileView : view;
  const overlayOpen =
    searchFocused || filterOpen || newMenuOpen || Boolean(peek || quick || editor || scopePrompt || shareFor || confirmDeleteCal);
  // Only Agenda (a real list) may retract the phone chrome. Day, 3-day and Month keep it visible.
  const chromeLocked = calendarChromeLocked({ isMobile, view: effectiveView, overlayOpen });

  useEffect(() => {
    if (chromeLocked) {
      scrollChromeRef.current = createScrollChromeState();
      onChromeHiddenChange?.(false);
    }
  }, [chromeLocked, onChromeHiddenChange]);

  useEffect(() => {
    scrollChromeRef.current = createScrollChromeState();
    onChromeHiddenChange?.(false);
  }, [anchor, calState, isMobile, mobileView, onChromeHiddenChange]);

  // The shell forced the bars back to shown (a sheet or dialog closed): rebase this controller so the next
  // scroll down can hide them again. No report, because the shell is already shown.
  const seenEpochRef = useRef(chromeEpoch);
  useEffect(() => {
    const next = rebaseOnEpoch(scrollChromeRef.current, seenEpochRef.current, chromeEpoch);
    scrollChromeRef.current = next.state;
    seenEpochRef.current = next.seen;
  }, [chromeEpoch]);

  const handleContentScroll = useCallback(
    (scrollTop: number, maxScrollTop?: number) => {
      const prev = scrollChromeRef.current;
      const next = stepScrollChrome(prev, scrollTop, { lockedVisible: chromeLocked, maxScrollTop });
      scrollChromeRef.current = next;
      if (next.hidden !== prev.hidden) {
        onChromeHiddenChange?.(next.hidden);
      }
    },
    [chromeLocked, onChromeHiddenChange],
  );

  /* ---------------- prefs + clock ---------------- */
  useEffect(() => {
    let live = true;
    getCalendarPrefs()
      .then((p) => {
        if (!live) return;
        setPrefs(p);
        setView(p.defaultView);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => window.clearTimeout(t);
  }, [query]);

  // The pill owns the text while it drives search. Copy it into the existing query state so the same
  // 250ms debounce and `listEvents({ q })` call apply. When the pill goes away the text is cleared, so a
  // hidden filter cannot stay applied to a field nobody can see.
  useEffect(() => {
    if (searchSource !== 'pill') return;
    setQuery(pillQueryText(searchQuery));
    return () => setQuery('');
  }, [searchSource, searchQuery]);

  /* ---------------- calendars ---------------- */
  useEffect(() => {
    let live = true;
    setCalState('loading');
    listCalendars()
      .then((list) => {
        if (!live) return;
        setCalendars(list);
        setCalState('ready');
        setCalError(null);
      })
      .catch((e) => {
        if (!live) return;
        setCalState('error');
        setCalError(describeCalendarError(e));
      });
    return () => {
      live = false;
    };
  }, [calNonce]);

  /* ---------------- events ---------------- */
  const days = useMemo(() => visibleDays(effectiveView, anchor, prefs), [effectiveView, anchor, prefs]);
  const rangeStart = days[0] ? startOfDay(days[0]) : startOfDay(anchor);
  const rangeEnd = addDays(days[days.length - 1] ?? anchor, 1);
  const rangeKey = `${rangeStart.getTime()}-${startOfDay(rangeEnd).getTime()}`;
  const reqRef = useRef(0);

  useEffect(() => {
    if (calState !== 'ready') return;
    const id = ++reqRef.current;
    setEvState((s) => (s === 'ready' ? 'ready' : 'loading'));
    const [s, e] = rangeKey.split('-').map(Number);
    listEvents({ start: new Date(s ?? 0), end: new Date(e ?? 0), q: debouncedQuery || undefined })
      .then((list) => {
        if (id !== reqRef.current) return;
        setEvents(list);
        setEvState('ready');
        setEvError(null);
      })
      .catch((err) => {
        if (id !== reqRef.current) return;
        setEvState('error');
        setEvError(describeCalendarError(err));
      });
  }, [rangeKey, debouncedQuery, evNonce, calState]);

  const reloadEvents = useCallback(() => setEvNonce((n) => n + 1), []);

  // External workspace write (e.g. Quanty MCP tool): refetch calendars + events.
  const refreshSeenRef = useRef(refreshToken);
  useEffect(() => {
    if (refreshSeenRef.current === refreshToken) return;
    refreshSeenRef.current = refreshToken;
    setCalNonce((n) => n + 1);
    setEvNonce((n) => n + 1);
  }, [refreshToken]);

  /* ---------------- open an event picked in the suite search ---------------- */
  const targetEvent = target?.kind === 'event' ? target : null;
  const targetStart = targetEvent?.start;
  useEffect(() => {
    if (!targetStart) return;
    const date = new Date(targetStart);
    if (!Number.isNaN(date.getTime())) setAnchor(startOfDay(date));
  }, [targetStart]);

  const peekedTargetRef = useRef<string | null>(null);
  const targetRetryRef = useRef<string | null>(null);
  useEffect(() => {
    if (!targetEvent) {
      peekedTargetRef.current = null;
      targetRetryRef.current = null;
      return;
    }
    if (evState !== 'ready' || peekedTargetRef.current === targetEvent.id) return;
    const occ = events.find(
      (ev) => ev.id === targetEvent.id || ev.seriesId === targetEvent.id || ev.occurrenceId === targetEvent.id,
    );
    if (!occ) {
      // The range may still be loading for the new anchor; give up only once the right day is showing.
      const start = new Date(targetEvent.start);
      if (days.some((d) => sameDay(d, start))) {
        if (targetRetryRef.current !== targetEvent.id) {
          // One forced refetch: a freshly created event may not be in the cached day range yet.
          targetRetryRef.current = targetEvent.id;
          reloadEvents();
          return;
        }
        peekedTargetRef.current = targetEvent.id;
        notify(`Couldn’t find “${targetEvent.title || 'that event'}” on the calendar.`, 'info');
        onTargetHandled?.();
      }
      return;
    }
    peekedTargetRef.current = targetEvent.id;
    const w = typeof window === 'undefined' ? 1024 : window.innerWidth;
    const h = typeof window === 'undefined' ? 768 : window.innerHeight;
    setQuick(null);
    setPeek({ occ, anchor: new DOMRect(w / 2 - 20, h / 3, 40, 24) });
    onTargetHandled?.();
  }, [days, evState, events, notify, onTargetHandled, reloadEvents, targetEvent]);

  const calendarById = useMemo(() => new Map(calendars.map((c) => [c.id, c])), [calendars]);
  const visibleCalIds = useMemo(() => new Set(calendars.filter((c) => c.visible).map((c) => c.id)), [calendars]);
  const defaultCalendarId = (calendars.find((c) => c.isDefault) ?? calendars[0])?.id ?? '';

  const shown = useMemo(
    () =>
      events.filter((ev) => {
        if (ev.status === 'cancelled') return false;
        if (calendars.length && !visibleCalIds.has(ev.calendarId)) return false;
        if (filters.hideDeclined && ev.myResponse === 'declined') return false;
        if (filters.meetingsOnly && !ev.attendees.length && !ev.onlineMeetingUrl) return false;
        if (filters.hideFree && ev.showAs === 'free') return false;
        return true;
      }),
    [events, calendars.length, visibleCalIds, filters],
  );
  const filterCount = Number(filters.hideDeclined) + Number(filters.meetingsOnly) + Number(filters.hideFree);

  /* ---------------- navigation ---------------- */
  const goToday = useCallback(() => setAnchor(startOfDay(new Date())), []);
  const goPrev = useCallback(() => setAnchor((a) => shiftAnchor(effectiveView, a, -1)), [effectiveView]);
  const goNext = useCallback(() => setAnchor((a) => shiftAnchor(effectiveView, a, 1)), [effectiveView]);

  const closeTransient = useCallback(() => {
    setPeek(null);
    setQuick(null);
  }, []);

  /* ---------------- create / edit ---------------- */
  const openNewEvent = useCallback(
    (opts: { start?: Date; end?: Date; isAllDay?: boolean; title?: string; calendarId?: string; online?: boolean } = {}) => {
      closeTransient();
      const base = sameDay(anchor, new Date()) ? new Date() : addMinutes(startOfDay(anchor), 9 * 60);
      const start = opts.start ?? nextHalfHour(base);
      const end = opts.end ?? addMinutes(start, 30);
      setEditor({
        start,
        end,
        isAllDay: Boolean(opts.isAllDay),
        calendarId: opts.calendarId || defaultCalendarId,
        title: opts.title,
        online: opts.online,
      });
    },
    [anchor, closeTransient, defaultCalendarId],
  );

  const openEditFor = useCallback(
    (occ: EventOccurrence) => {
      closeTransient();
      const edit = async (scope: EditScope) => {
        const span = occurrenceSpan(occ);
        if (scope === 'this' || !isRecurring(occ)) {
          setEditor({
            event: occ,
            start: span.start,
            end: span.end,
            isAllDay: occ.isAllDay,
            calendarId: occ.calendarId,
            scope: isRecurring(occ) ? 'this' : 'all',
            occurrenceStart: span.start,
            occurrenceEnd: span.end,
          });
          return;
        }
        let master: CalendarEvent = occ;
        try {
          master = await getEvent(occ.seriesId ?? occ.id);
        } catch {
          master = occ;
        }
        const ms = occurrenceSpan({ ...occ, ...master, occurrenceStart: master.start, occurrenceEnd: master.end });
        setEditor({ event: master, start: ms.start, end: ms.end, isAllDay: master.isAllDay, calendarId: master.calendarId, scope: 'all' });
      };
      if (isRecurring(occ)) setScopePrompt({ action: 'edit', occ, run: (s) => void edit(s) });
      else void edit('all');
    },
    [closeTransient],
  );

  const saveEditor = useCallback(
    async (input: EventInput) => {
      if (!editor) return;
      if (editor.event) {
        const scope: EditScope = editor.scope ?? 'all';
        const ev = editor.event as Partial<EventOccurrence> & CalendarEvent;
        const id = scope === 'this' && ev.occurrenceId ? ev.occurrenceId : (ev.seriesId ?? ev.id);
        await patchEvent(id, input, scope);
        notify('Event updated', 'ok');
      } else {
        await createEvent(input);
        notify(input.attendees?.length ? 'Event saved. Review and send the invitation from Drafts.' : 'Event created', 'ok');
      }
      setEditor(null);
      reloadEvents();
    },
    [editor, notify, reloadEvents],
  );

  const quickSave = useCallback(
    async (title: string, calendarId: string) => {
      if (!quick) return;
      const tz = prefs.timeZone || localTimeZone();
      await createEvent({
        calendarId: calendarId || undefined,
        title: title.trim() || '(No title)',
        start: quick.isAllDay ? allDayIso(quick.start) : quick.start.toISOString(),
        end: quick.isAllDay ? allDayIso(quick.end) : quick.end.toISOString(),
        timeZone: tz,
        isAllDay: quick.isAllDay,
        reminderMinutes: quick.isAllDay ? null : 15,
        showAs: quick.isAllDay ? 'free' : 'busy',
        attendees: [],
        categories: [],
        sensitivity: 'normal',
      });
      setQuick(null);
      notify('Event created', 'ok');
      reloadEvents();
    },
    [quick, prefs.timeZone, notify, reloadEvents],
  );

  const onSlotCreate = useCallback(
    (start: Date, end: Date, rect: DOMRect, isAllDay = false) => {
      setPeek(null);
      if (isMobile) {
        openNewEvent({ start, end, isAllDay });
        return;
      }
      setQuick({ start, end, isAllDay, anchor: rect });
    },
    [isMobile, openNewEvent],
  );

  /* ---------------- move / resize ---------------- */
  const moveOccurrence = useCallback(
    (occ: EventOccurrence, start: Date, end: Date) => {
      const run = async (scope: EditScope) => {
        const span = occurrenceSpan(occ);
        const deltaS = start.getTime() - span.start.getTime();
        const deltaE = end.getTime() - span.end.getTime();
        // Optimistic update for this occurrence.
        setEvents((list) =>
          list.map((x) =>
            x.occurrenceId === occ.occurrenceId ? { ...x, occurrenceStart: start.toISOString(), occurrenceEnd: end.toISOString() } : x,
          ),
        );
        try {
          if (scope === 'this' || !isRecurring(occ)) {
            const id = isRecurring(occ) ? occ.occurrenceId : occ.id;
            await patchEvent(id, { start: start.toISOString(), end: end.toISOString() }, isRecurring(occ) ? 'this' : 'all');
          } else {
            const ms = new Date(occ.start).getTime() + deltaS;
            const me = new Date(occ.end).getTime() + deltaE;
            await patchEvent(occ.seriesId ?? occ.id, { start: new Date(ms).toISOString(), end: new Date(me).toISOString() }, 'all');
          }
          notify('Event moved', 'ok');
        } catch (e) {
          notify(describeCalendarError(e), 'error');
        } finally {
          reloadEvents();
        }
      };
      if (isRecurring(occ)) setScopePrompt({ action: 'move', occ, run: (s) => void run(s) });
      else void run('all');
    },
    [notify, reloadEvents],
  );

  /* ---------------- delete / respond ---------------- */
  const deleteOccurrence = useCallback(
    (occ: EventOccurrence) => {
      const run = async (scope: EditScope) => {
        setBusy(true);
        try {
          const id = scope === 'this' && isRecurring(occ) ? occ.occurrenceId : (occ.seriesId ?? occ.id);
          await deleteEvent(id, isRecurring(occ) ? scope : 'all');
          setPeek(null);
          setEditor(null);
          notify(scope === 'this' && isRecurring(occ) ? 'Occurrence deleted' : 'Event deleted', 'ok');
          reloadEvents();
        } catch (e) {
          notify(describeCalendarError(e), 'error');
        } finally {
          setBusy(false);
        }
      };
      if (isRecurring(occ)) setScopePrompt({ action: 'delete', occ, run: (s) => void run(s) });
      else void run('all');
    },
    [notify, reloadEvents],
  );

  const respond = useCallback(
    async (occ: EventOccurrence, r: 'accepted' | 'tentative' | 'declined') => {
      setBusy(true);
      try {
        await respondToEvent(occ.seriesId ?? occ.id, r);
        setPeek((p) => (p && p.occ.occurrenceId === occ.occurrenceId ? { ...p, occ: { ...p.occ, myResponse: r } } : p));
        notify(r === 'accepted' ? 'Accepted' : r === 'tentative' ? 'Tentatively accepted' : 'Declined', 'ok');
        reloadEvents();
      } catch (e) {
        notify(describeCalendarError(e), 'error');
      } finally {
        setBusy(false);
      }
    },
    [notify, reloadEvents],
  );

  const emailAttendees = useCallback(
    (ev: CalendarEvent | { attendees: Attendee[]; title: string; organizer?: CalendarEvent['organizer'] }) => {
      if (!onCompose) return;
      const to = attendeeAddresses({ organizer: ev.organizer ?? { email: ownerEmail }, attendees: ev.attendees } as CalendarEvent, ownerEmail);
      if (!to.length) {
        notify('This event has no other attendees.', 'info');
        return;
      }
      onCompose({ to, subject: ev.title || '' });
    },
    [onCompose, ownerEmail, notify],
  );

  /* ---------------- calendars actions ---------------- */
  const replaceCalendar = (cal: Calendar) => setCalendars((list) => list.map((c) => (c.id === cal.id ? cal : c)));

  const toggleCalendar = useCallback(
    (cal: Calendar) => {
      const next = !cal.visible;
      setCalendars((list) => list.map((c) => (c.id === cal.id ? { ...c, visible: next } : c)));
      patchCalendar(cal.id, { visible: next })
        .then(replaceCalendar)
        .catch((e) => {
          setCalendars((list) => list.map((c) => (c.id === cal.id ? { ...c, visible: cal.visible } : c)));
          notify(describeCalendarError(e), 'error');
        });
    },
    [notify],
  );

  const colorCalendar = useCallback(
    (cal: Calendar, color: Calendar['color']) => {
      setCalendars((list) => list.map((c) => (c.id === cal.id ? { ...c, color } : c)));
      setEvents((list) => list.map((e) => (e.calendarId === cal.id ? { ...e, color } : e)));
      patchCalendar(cal.id, { color })
        .then(replaceCalendar)
        .catch((e) => {
          setCalendars((list) => list.map((c) => (c.id === cal.id ? { ...c, color: cal.color } : c)));
          notify(describeCalendarError(e), 'error');
          reloadEvents();
        });
    },
    [notify, reloadEvents],
  );

  const removeCalendar = useCallback(
    async (cal: Calendar) => {
      try {
        await deleteCalendar(cal.id);
        setCalendars((list) => list.filter((c) => c.id !== cal.id));
        setEvents((list) => list.filter((e) => e.calendarId !== cal.id));
        notify(`Deleted \u201c${cal.name}\u201d`, 'ok');
      } catch (e) {
        notify(describeCalendarError(e), 'error');
      }
    },
    [notify],
  );

  /* ---------------- keyboard ---------------- */
  const modalOpen = Boolean(editor || scopePrompt || shareFor || confirmDeleteCal);
  const keyState = useRef({ modalOpen, goPrev, goNext, goToday, closeTransient, openNewEvent, isMobile, peek, quick });
  keyState.current = { modalOpen, goPrev, goNext, goToday, closeTransient, openNewEvent, isMobile, peek, quick };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = keyState.current;
      if (s.modalOpen || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') {
        if (s.peek || s.quick) {
          s.closeTransient();
          e.preventDefault();
        }
        return;
      }
      if (isTypingTarget(e.target)) return;
      const k = e.key;
      if (k === 'ArrowLeft') {
        e.preventDefault();
        s.goPrev();
      } else if (k === 'ArrowRight') {
        e.preventDefault();
        s.goNext();
      } else if (k === 't' || k === 'T') {
        s.goToday();
      } else if (k === 'n' || k === 'N') {
        e.preventDefault();
        s.openNewEvent();
      } else if (k >= '1' && k <= '4') {
        const idx = Number(k) - 1;
        if (s.isMobile) {
          const v = MOBILE_VIEWS[idx];
          if (v) setMobileView(v.key);
        } else {
          const v = DESKTOP_VIEWS[idx];
          if (v) setView(v.key);
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /* ---------------- render helpers ---------------- */
  const title = fmtRangeTitle(effectiveView, anchor, days);
  const selectedId = peek?.occ.occurrenceId ?? null;
  const busyDays = useMemo(() => {
    const set = new Set<string>();
    for (const ev of shown) set.add(dayKey(occurrenceSpan(ev).start));
    return set;
  }, [shown]);

  const openPeek = (occ: EventOccurrence, rect: DOMRect) => {
    setQuick(null);
    setPeek((p) => (p && p.occ.occurrenceId === occ.occurrenceId ? null : { occ, anchor: rect }));
  };

  const mainContent = () => {
    if (calState === 'loading') {
      return (
        <div className="qm-cal-state" role="status">
          <span className="qm-cal-spinner" aria-hidden />
          <span>Loading calendar…</span>
        </div>
      );
    }
    if (calState === 'error') {
      return (
        <div className="qm-cal-state error" role="alert">
          <AlertTriangle size={28} aria-hidden />
          <strong>Calendar couldn&rsquo;t load</strong>
          <span className="qm-cal-muted">{calError}</span>
          <button type="button" className="qm-cal-btn primary" onClick={() => setCalNonce((n) => n + 1)}>
            <RefreshCw size={14} aria-hidden /> Retry
          </button>
        </div>
      );
    }
    if (effectiveView === 'agenda') {
      return (
        <AgendaList
          anchor={anchor}
          days={days}
          occurrences={shown}
          weekStart={prefs.weekStart}
          now={now}
          onPickDay={(d) => setAnchor(startOfDay(d))}
          onOpen={openPeek}
          onCreateDay={(d) => openNewEvent({ start: addMinutes(startOfDay(d), 9 * 60), end: addMinutes(startOfDay(d), 9 * 60 + 30) })}
          onScrollTop={handleContentScroll}
        />
      );
    }
    if (effectiveView === 'month') {
      return (
        <MonthView
          days={days}
          anchor={anchor}
          occurrences={shown}
          prefs={prefs}
          now={now}
          selectedId={selectedId}
          onOpen={openPeek}
          onEdit={openEditFor}
          onCreateDay={(d, rect) => onSlotCreate(startOfDay(d), addDays(startOfDay(d), 1), rect, true)}
          onShowDay={(d) => {
            setAnchor(startOfDay(d));
            if (isMobile) setMobileView('day');
            else setView('day');
          }}
        />
      );
    }
    return (
      <TimeGrid
        days={days}
        occurrences={shown}
        prefs={prefs}
        now={now}
        selectedId={selectedId}
        onCreate={(s, e, rect) => onSlotCreate(s, e, rect)}
        onCreateAllDay={(d, rect) => onSlotCreate(startOfDay(d), addDays(startOfDay(d), 1), rect, true)}
        onOpen={openPeek}
        onEdit={openEditFor}
        onMove={moveOccurrence}
        onPickDay={(d) => {
          setAnchor(startOfDay(d));
          if (isMobile) setMobileView('day');
          else setView('day');
        }}
        onScrollTop={handleContentScroll}
      />
    );
  };

  const eventsBanner =
    calState === 'ready' && evState === 'error' ? (
      <div className="qm-cal-banner" role="alert">
        <AlertTriangle size={16} aria-hidden />
        <span>{evError ?? 'Events couldn\u2019t load.'}</span>
        <button type="button" className="qm-cal-btn sm" onClick={reloadEvents}>
          Retry
        </button>
      </div>
    ) : null;

  const emptyAction = emptyHintAction(searchSource, Boolean(debouncedQuery), Boolean(filterCount));
  const emptyHint =
    calState === 'ready' && evState === 'ready' && !shown.length && (debouncedQuery || filterCount) ? (
      <div className="qm-cal-banner info" role="status">
        <span>
          {debouncedQuery ? `No events match \u201c${debouncedQuery}\u201d in this range.` : 'No events match the current filters.'}
        </span>
        {emptyAction.label ? (
          <button
            type="button"
            className="qm-cal-btn sm"
            onClick={() => {
              if (emptyAction.clearQuery) setQuery('');
              if (emptyAction.clearFilters) setFilters(DEFAULT_FILTERS);
            }}
          >
            {emptyAction.label}
          </button>
        ) : null}
      </div>
    ) : null;

  const filterMenu = (
    <Menu anchorRef={filterBtn} open={filterOpen} onClose={() => setFilterOpen(false)} align={isMobile ? 'right' : 'left'}>
      <div className="qm-cal-menu-label">Show</div>
      {(
        [
          ['hideDeclined', 'Hide declined events'],
          ['meetingsOnly', 'Meetings only'],
          ['hideFree', 'Hide events shown as Free'],
        ] as const
      ).map(([key, label]) => (
        <label key={key} className="qm-cal-menu-item check">
          <input type="checkbox" checked={filters[key]} onChange={(e) => setFilters((f) => ({ ...f, [key]: e.target.checked }))} />
          <span>{label}</span>
        </label>
      ))}
      {filterCount ? (
        <>
          <div className="qm-cal-menu-sep" />
          <button type="button" className="qm-cal-menu-item" onClick={() => setFilters(DEFAULT_FILTERS)}>
            Clear filters
          </button>
        </>
      ) : null}
    </Menu>
  );

  const searchBox = (
    <label className="qm-cal-search">
      <Search size={14} aria-hidden />
      <input
        type="search"
        placeholder="Search events"
        aria-label="Search events"
        value={query}
        maxLength={200}
        onFocus={() => setSearchFocused(true)}
        onBlur={() => setSearchFocused(false)}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && query) {
            e.stopPropagation();
            setQuery('');
          }
        }}
      />
      {query ? (
        <button type="button" className="qm-cal-icon-btn sm" aria-label="Clear search" onClick={() => setQuery('')}>
          <X size={12} />
        </button>
      ) : null}
    </label>
  );

  const overlays = (
    <>
      {peek ? (
        <EventPeek
          occ={peek.occ}
          anchor={peek.anchor}
          calendar={calendarById.get(peek.occ.calendarId)}
          ownerEmail={ownerEmail}
          busy={busy}
          onClose={() => setPeek(null)}
          onEdit={() => openEditFor(peek.occ)}
          onDelete={() => deleteOccurrence(peek.occ)}
          onRespond={(r) => void respond(peek.occ, r)}
          onEmailAttendees={onCompose && peek.occ.attendees.length ? () => emailAttendees(peek.occ) : null}
        />
      ) : null}
      {quick ? (
        <QuickCreate
          draft={quick}
          calendars={calendars}
          defaultCalendarId={defaultCalendarId}
          onClose={() => setQuick(null)}
          onSave={quickSave}
          onMore={(t, calendarId) => {
            const q = quick;
            setQuick(null);
            openNewEvent({ start: q.start, end: q.end, isAllDay: q.isAllDay, title: t, calendarId });
          }}
        />
      ) : null}
      {editor ? (
        <EventEditor
          key={`${editor.event?.id ?? 'new'}-${editor.start.getTime()}`}
          draft={editor}
          calendars={calendars}
          prefs={prefs}
          ownerEmail={ownerEmail}
          onClose={() => setEditor(null)}
          onSave={saveEditor}
          onDelete={
            editor.event
              ? () => {
                  const ev = editor.event as EventOccurrence;
                  if (editor.scope === 'this' && ev.occurrenceId) {
                    setEditor(null);
                    void deleteEvent(ev.occurrenceId, 'this')
                      .then(() => {
                        notify('Occurrence deleted', 'ok');
                        reloadEvents();
                      })
                      .catch((e) => notify(describeCalendarError(e), 'error'));
                  } else {
                    setEditor(null);
                    void deleteEvent(ev.id, 'all')
                      .then(() => {
                        notify('Event deleted', 'ok');
                        reloadEvents();
                      })
                      .catch((e) => notify(describeCalendarError(e), 'error'));
                  }
                }
              : undefined
          }
          onEmailAttendees={onCompose ? (attendees, t) => emailAttendees({ attendees, title: t, organizer: editor.event?.organizer }) : undefined}
        />
      ) : null}
      {scopePrompt ? <ScopeDialog prompt={scopePrompt} onClose={() => setScopePrompt(null)} /> : null}
      {shareFor && calendars.length ? (
        <ShareDialog
          calendars={calendars}
          initialId={shareFor}
          ownerEmail={ownerEmail}
          onClose={() => setShareFor(null)}
          onSave={async (cal, shares) => {
            const updated = await putCalendarShares(cal.id, shares);
            replaceCalendar(updated);
            notify(shares.length ? `Sharing updated for \u201c${cal.name}\u201d` : `\u201c${cal.name}\u201d is no longer shared`, 'ok');
          }}
        />
      ) : null}
      {confirmDeleteCal ? (
        <ConfirmDialog
          title="Delete calendar"
          body={`Delete \u201c${confirmDeleteCal.name}\u201d and all of its events? This can\u2019t be undone.`}
          confirm="Delete"
          onClose={() => setConfirmDeleteCal(null)}
          onConfirm={() => void removeCalendar(confirmDeleteCal)}
        />
      ) : null}
    </>
  );

  /* ---------------- mobile ---------------- */
  if (isMobile) {
    return (
      <section className="qm-cal mobile" aria-label="Calendar">
        <header className="qm-cal-m-head">
          {phoneLead}
          <h1 className="qm-cal-m-title">{effectiveView === 'agenda' || effectiveView === 'month' ? title : title.replace(/,\s*\d{4}$/, '')}</h1>
          <button type="button" className="qm-cal-icon-btn" aria-label="Today" onClick={goToday}>
            <CalendarDays size={20} />
            <span className="qm-cal-m-today">{now.getDate()}</span>
          </button>
          <button ref={filterBtn} type="button" className={`qm-cal-icon-btn ${filterCount ? 'on' : ''}`} aria-label="Filter" onClick={() => setFilterOpen((v) => !v)}>
            <Filter size={20} />
          </button>
        </header>
        <div className="qm-cal-m-bar">
          <div className="qm-cal-seg" role="tablist" aria-label="View">
            {MOBILE_VIEWS.map((v) => (
              <button key={v.key} type="button" role="tab" aria-selected={mobileView === v.key} className={mobileView === v.key ? 'on' : ''} onClick={() => setMobileView(v.key)}>
                {v.label}
              </button>
            ))}
          </div>
          <div className="qm-cal-m-nav">
            <button type="button" className="qm-cal-icon-btn sm" aria-label="Previous" onClick={goPrev}>
              <ChevronLeft size={18} />
            </button>
            <button type="button" className="qm-cal-icon-btn sm" aria-label="Next" onClick={goNext}>
              <ChevronRight size={18} />
            </button>
          </div>
        </div>
        {searchSource === 'field' ? <div className="qm-cal-m-search">{searchBox}</div> : null}
        {eventsBanner}
        {emptyHint}
        <div className="qm-cal-main-body">{mainContent()}</div>
        {calState === 'ready' ? (
          <button type="button" className="qm-cal-fab" aria-label="New event" onClick={() => openNewEvent()}>
            <Plus size={24} />
          </button>
        ) : null}
        {filterMenu}
        {overlays}
      </section>
    );
  }

  /* ---------------- desktop ---------------- */
  return (
    <section className="qm-cal" aria-label="Calendar">
      <div className="qm-cal-ribbon" role="toolbar" aria-label="Calendar actions">
        <div className="qm-cal-split">
          <button type="button" className="qm-cal-split-main" onClick={() => openNewEvent()} disabled={calState !== 'ready'}>
            <CalendarPlus size={16} aria-hidden />
            <span>New event</span>
          </button>
          <button
            ref={newMenuBtn}
            type="button"
            className="qm-cal-split-caret"
            aria-label="More new options"
            aria-haspopup="menu"
            aria-expanded={newMenuOpen}
            disabled={calState !== 'ready'}
            onClick={() => setNewMenuOpen((v) => !v)}
          >
            <ChevronDown size={14} />
          </button>
        </div>
        <Menu anchorRef={newMenuBtn} open={newMenuOpen} onClose={() => setNewMenuOpen(false)}>
          <button
            type="button"
            role="menuitem"
            className="qm-cal-menu-item"
            onClick={() => {
              setNewMenuOpen(false);
              openNewEvent();
            }}
          >
            <CalendarPlus size={14} aria-hidden /> Event
          </button>
          <button
            type="button"
            role="menuitem"
            className="qm-cal-menu-item"
            onClick={() => {
              setNewMenuOpen(false);
              openNewEvent({ online: true });
            }}
          >
            <Video size={14} aria-hidden /> QuantMail Meet meeting
          </button>
          <button
            type="button"
            role="menuitem"
            className="qm-cal-menu-item"
            onClick={() => {
              setNewMenuOpen(false);
              const d = startOfDay(anchor);
              openNewEvent({ start: d, end: addDays(d, 1), isAllDay: true });
            }}
          >
            <CalendarDays size={14} aria-hidden /> All-day event
          </button>
        </Menu>
        <span className="qm-cal-ribbon-sep" aria-hidden />
        <div className="qm-cal-views" role="tablist" aria-label="View">
          {DESKTOP_VIEWS.map((v) => (
            <button
              key={v.key}
              type="button"
              role="tab"
              aria-selected={view === v.key}
              className={`qm-cal-rbtn ${view === v.key ? 'on' : ''}`}
              title={`${v.label} (${v.hint})`}
              onClick={() => setView(v.key)}
            >
              {v.label}
            </button>
          ))}
        </div>
        <span className="qm-cal-ribbon-sep" aria-hidden />
        <button
          ref={filterBtn}
          type="button"
          className={`qm-cal-rbtn ${filterCount ? 'on' : ''}`}
          aria-haspopup="menu"
          aria-expanded={filterOpen}
          onClick={() => setFilterOpen((v) => !v)}
        >
          <Filter size={16} aria-hidden /> Filter{filterCount ? ` (${filterCount})` : ''}
        </button>
        <button type="button" className="qm-cal-rbtn" disabled={!calendars.length} onClick={() => setShareFor(defaultCalendarId)}>
          <Share2 size={16} aria-hidden /> Share
        </button>
        <button type="button" className="qm-cal-rbtn" onClick={() => window.print()}>
          <Printer size={16} aria-hidden /> Print
        </button>
      </div>
      {filterMenu}

      <div className="qm-cal-body">
        {paneOpen ? (
          <aside className="qm-cal-pane" aria-label="Calendars">
            <MiniMonth prefs={prefs} selected={anchor} highlight={effectiveView === 'month' ? [] : days} busyDays={busyDays} onPick={(d) => setAnchor(startOfDay(d))} />
            {calState === 'ready' ? (
              <CalendarList
                calendars={calendars}
                onToggle={toggleCalendar}
                onAdd={async (name, color) => {
                  try {
                    const cal = await createCalendar(name, color);
                    setCalendars((list) => [...list, cal]);
                    notify(`Added \u201c${cal.name}\u201d`, 'ok');
                  } catch (e) {
                    throw new Error(describeCalendarError(e));
                  }
                }}
                onRename={async (cal, name) => {
                  try {
                    replaceCalendar(await patchCalendar(cal.id, { name }));
                  } catch (e) {
                    throw new Error(describeCalendarError(e));
                  }
                }}
                onColor={colorCalendar}
                onDelete={(cal) => setConfirmDeleteCal(cal)}
                onShare={(cal) => setShareFor(cal.id)}
              />
            ) : null}
          </aside>
        ) : null}

        <div className="qm-cal-main">
          <div className="qm-cal-nav">
            <button
              type="button"
              className="qm-cal-icon-btn"
              aria-label={paneOpen ? 'Hide calendar pane' : 'Show calendar pane'}
              aria-expanded={paneOpen}
              onClick={() => setPaneOpen((v) => !v)}
            >
              <CalendarDays size={18} />
            </button>
            <button type="button" className="qm-cal-btn" onClick={goToday} title="Today (T)">
              Today
            </button>
            <button type="button" className="qm-cal-icon-btn" aria-label="Previous" title="Previous (Left arrow)" onClick={goPrev}>
              <ChevronLeft size={18} />
            </button>
            <button type="button" className="qm-cal-icon-btn" aria-label="Next" title="Next (Right arrow)" onClick={goNext}>
              <ChevronRight size={18} />
            </button>
            <h1 className="qm-cal-range" aria-live="polite">
              {title}
            </h1>
            {evState === 'loading' && calState === 'ready' ? <span className="qm-cal-spinner sm" role="status" aria-label="Loading events" /> : null}
            <span className="qm-cal-grow" />
            {searchBox}
          </div>
          {eventsBanner}
          {emptyHint}
          <div className="qm-cal-main-body">{mainContent()}</div>
        </div>
      </div>
      {overlays}
    </section>
  );
}
