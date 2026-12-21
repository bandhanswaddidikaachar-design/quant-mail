'use client';

/**
 * Day / Work week / Week time grid: 30-minute rows, all-day row, current-time line,
 * overlapping events laid out in columns, click/drag on empty space to create,
 * drag an event to move it, drag its bottom edge to resize.
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Repeat, Video } from 'lucide-react';
import type { CalendarPrefs, EventOccurrence } from '@/lib/api-calendar';
import {
  HOUR_PX,
  MIN_PX,
  SCROLL_TO_HOUR,
  SNAP_MIN,
  addDays,
  addMinutes,
  colorVar,
  dayKey,
  fmtDate,
  fmtHour,
  fmtTime,
  isAllDayRow,
  isRecurring,
  layoutColumns,
  minutesOfDay,
  occurrenceSpan,
  overlapsDay,
  parseHHMM,
  sameDay,
  startOfDay,
  type Span,
} from './cal-utils';

export interface PlacedOccurrence {
  occ: EventOccurrence;
  span: Span;
}

interface TimeGridProps {
  days: Date[];
  occurrences: EventOccurrence[];
  prefs: CalendarPrefs;
  now: Date;
  selectedId: string | null;
  onCreate: (start: Date, end: Date, anchor: DOMRect) => void;
  onCreateAllDay: (day: Date, anchor: DOMRect) => void;
  onOpen: (occ: EventOccurrence, anchor: DOMRect) => void;
  onEdit: (occ: EventOccurrence) => void;
  onMove: (occ: EventOccurrence, start: Date, end: Date) => void;
  onPickDay: (day: Date) => void;
  onScrollTop?: (scrollTop: number, maxScrollTop?: number) => void;
}

type DragState =
  | {
      kind: 'move' | 'resize';
      occ: EventOccurrence;
      span: Span;
      originX: number;
      originY: number;
      originCol: number;
      started: boolean;
      deltaMin: number;
      deltaDays: number;
    }
  | { kind: 'create'; col: number; startMin: number; endMin: number; originY: number; started: boolean };

const snap = (m: number) => Math.round(m / SNAP_MIN) * SNAP_MIN;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function TimeGrid(props: TimeGridProps) {
  const { days, occurrences, prefs, now, selectedId, onCreate, onCreateAllDay, onOpen, onEdit, onMove, onPickDay, onScrollTop } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const colsRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  dragRef.current = drag;
  const suppressClick = useRef(false);

  const firstKey = days.length ? dayKey(days[0]!) : '';
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Start at working hours, unless today is shown and the current time
    // falls outside that window (early morning / late evening): then start
    // just above "now" so new events at the default time are visible.
    let hour = SCROLL_TO_HOUR;
    if (days.some((d) => sameDay(d, now))) {
      const visibleHours = Math.max(1, Math.floor(el.clientHeight / HOUR_PX));
      const nowHour = now.getHours();
      if (nowHour < SCROLL_TO_HOUR || nowHour >= SCROLL_TO_HOUR + visibleHours - 1) {
        hour = Math.max(0, nowHour - 1);
      }
    }
    // Hour labels are centred on their line (translateY(-50%)), so leave
    // room above the first visible hour or its label is clipped.
    el.scrollTop = Math.max(0, hour * HOUR_PX - 14);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only re-scroll when the visible range changes, not every clock tick
  }, [firstKey, days.length]);

  const { allDay, timed } = useMemo(() => {
    const ad: PlacedOccurrence[] = [];
    const tm: PlacedOccurrence[] = [];
    for (const occ of occurrences) {
      const span = occurrenceSpan(occ);
      (isAllDayRow(span) ? ad : tm).push({ occ, span });
    }
    return { allDay: ad, timed: tm };
  }, [occurrences]);

  /** Per-day timed segments (events crossing midnight are split). */
  const perDay = useMemo(() => {
    return days.map((day) => {
      const ds = startOfDay(day);
      const de = addDays(ds, 1);
      const segs = timed
        .filter((p) => overlapsDay(p.span, day))
        .map((p) => {
          const s = p.span.start < ds ? 0 : minutesOfDay(p.span.start);
          const e = p.span.end > de ? 1440 : Math.max(s + 15, (p.span.end.getTime() - ds.getTime()) / 60_000);
          return { ...p, s, e, key: p.occ.occurrenceId };
        });
      const slots = layoutColumns(segs.map((x) => ({ key: x.key, start: x.s, end: x.e })));
      return segs.map((x) => ({ ...x, slot: slots.get(x.key) ?? { col: 0, cols: 1 } }));
    });
  }, [days, timed]);

  /** All-day lanes across visible columns. */
  const allDayLanes = useMemo(() => {
    const first = days[0] ? startOfDay(days[0]) : new Date();
    const colOf = (d: Date) => days.findIndex((x) => sameDay(x, d));
    const items = allDay
      .map((p) => {
        let s = -1;
        let e = -1;
        days.forEach((d, i) => {
          if (overlapsDay(p.span, d)) {
            if (s === -1) s = i;
            e = i;
          }
        });
        return { ...p, s, e, contL: p.span.start < first, contR: e >= 0 && colOf(p.span.end) === -1 && p.span.end > addDays(days[e]!, 1) };
      })
      .filter((x) => x.s >= 0)
      .sort((a, b) => a.s - b.s || b.e - b.s - (a.e - a.s));
    const laneEnds: number[] = [];
    return items.map((it) => {
      let lane = laneEnds.findIndex((end) => end < it.s);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(it.e);
      } else laneEnds[lane] = it.e;
      return { ...it, lane };
    });
  }, [allDay, days]);
  const laneCount = allDayLanes.reduce((m, x) => Math.max(m, x.lane + 1), 0);

  const workStart = parseHHMM(prefs.workStart, 540);
  const workEnd = parseHHMM(prefs.workEnd, 1020);

  const pointToCell = (clientX: number, clientY: number) => {
    const el = colsRef.current;
    if (!el) return { col: 0, min: 0 };
    const r = el.getBoundingClientRect();
    const col = clamp(Math.floor(((clientX - r.left) / r.width) * days.length), 0, days.length - 1);
    const min = clamp((clientY - r.top) / MIN_PX, 0, 1440);
    return { col, min };
  };

  const onColumnPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('.qm-cal-ev')) return;
    const { col, min } = pointToCell(e.clientX, e.clientY);
    const start = Math.floor(min / 30) * 30;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ kind: 'create', col, startMin: start, endMin: start + 30, originY: e.clientY, started: false });
  };

  const onEventPointerDown = (e: ReactPointerEvent<HTMLElement>, p: PlacedOccurrence, kind: 'move' | 'resize', col: number) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ kind, occ: p.occ, span: p.span, originX: e.clientX, originY: e.clientY, originCol: col, started: false, deltaMin: 0, deltaDays: 0 });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const moved = Math.abs(e.clientY - d.originY) > 4 || ('originX' in d && Math.abs(e.clientX - d.originX) > 4);
    if (!d.started && !moved) return;
    if (d.kind === 'create') {
      const { min } = pointToCell(e.clientX, e.clientY);
      const anchor = d.startMin;
      const m = Math.ceil(min / 30) * 30;
      setDrag({ ...d, started: true, endMin: Math.max(anchor + 30, m) });
      return;
    }
    const { col } = pointToCell(e.clientX, e.clientY);
    const deltaMin = snap((e.clientY - d.originY) / MIN_PX);
    setDrag({ ...d, started: true, deltaMin, deltaDays: d.kind === 'move' ? col - d.originCol : 0 });
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (!d) return;
    const rect = new DOMRect(e.clientX, e.clientY, 1, 1);
    if (d.kind === 'create') {
      const day = days[d.col];
      if (!day) return;
      const base = startOfDay(day);
      onCreate(addMinutes(base, d.startMin), addMinutes(base, d.endMin), rect);
      return;
    }
    if (!d.started) return;
    suppressClick.current = true;
    window.setTimeout(() => (suppressClick.current = false), 0);
    if (d.kind === 'move') {
      if (!d.deltaMin && !d.deltaDays) return;
      const s = addMinutes(addDays(d.span.start, d.deltaDays), d.deltaMin);
      const en = addMinutes(addDays(d.span.end, d.deltaDays), d.deltaMin);
      onMove(d.occ, s, en);
    } else {
      if (!d.deltaMin) return;
      const en = addMinutes(d.span.end, d.deltaMin);
      const minEnd = addMinutes(d.span.start, SNAP_MIN);
      onMove(d.occ, d.span.start, en < minEnd ? minEnd : en);
    }
  };

  const nowMin = minutesOfDay(now);
  const todayCol = days.findIndex((d) => sameDay(d, now));

  return (
    <div className="qm-cal-tg" style={{ ['--qm-cal-cols' as string]: days.length }}>
      <div className="qm-cal-tg-head">
        <div className="qm-cal-tg-gutter" />
        <div className="qm-cal-tg-days">
          {days.map((d) => {
            const today = sameDay(d, now);
            return (
              <button key={dayKey(d)} type="button" className={`qm-cal-tg-dayhead ${today ? 'today' : ''}`} onClick={() => onPickDay(d)}>
                <span className="num">{d.getDate()}</span>
                <span className="dow">{fmtDate(d, { weekday: 'short' })}</span>
              </button>
            );
          })}
        </div>
        <div className="qm-cal-tg-scrollpad" />
      </div>

      <div className="qm-cal-tg-allday">
        <div className="qm-cal-tg-gutter label">All day</div>
        <div
          className="qm-cal-tg-allday-cells"
          style={{ gridTemplateRows: `repeat(${Math.max(1, laneCount)}, 24px)` }}
        >
          {days.map((d, i) => (
            <button
              key={dayKey(d)}
              type="button"
              className="qm-cal-tg-allday-slot"
              style={{ gridColumn: `${i + 1} / ${i + 2}`, gridRow: `1 / ${Math.max(1, laneCount) + 1}` }}
              aria-label={`New all-day event on ${fmtDate(d, { weekday: 'long', month: 'long', day: 'numeric' })}`}
              onClick={(e) => onCreateAllDay(d, e.currentTarget.getBoundingClientRect())}
            />
          ))}
          {allDayLanes.map((it) => (
            <button
              key={it.occ.occurrenceId}
              type="button"
              className={`qm-cal-chip ${selectedId === it.occ.occurrenceId ? 'sel' : ''} ${it.occ.myResponse === 'tentative' ? 'tentative' : ''} ${it.contL ? 'cont-l' : ''} ${it.contR ? 'cont-r' : ''}`}
              style={{ gridColumn: `${it.s + 1} / ${it.e + 2}`, gridRow: `${it.lane + 1}`, ['--qm-cal-c' as string]: colorVar(it.occ.color) }}
              onClick={(e) => onOpen(it.occ, e.currentTarget.getBoundingClientRect())}
              onDoubleClick={() => onEdit(it.occ)}
            >
              <span className="qm-cal-chip-title">{it.occ.title || '(No title)'}</span>
            </button>
          ))}
        </div>
        <div className="qm-cal-tg-scrollpad" />
      </div>

      <div className="qm-cal-tg-scroll" ref={scrollRef} onScroll={(event) => {
        const el = event.currentTarget;
        onScrollTop?.(el.scrollTop, el.scrollHeight - el.clientHeight);
      }}>
        <div className="qm-cal-tg-body" style={{ height: 24 * HOUR_PX }}>
          <div className="qm-cal-tg-gutter hours">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} className="qm-cal-tg-hour" style={{ top: h * HOUR_PX }}>
                {h === 0 ? '' : fmtHour(h)}
              </span>
            ))}
          </div>
          <div
            className="qm-cal-tg-cols"
            ref={colsRef}
            onPointerDown={onColumnPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => setDrag(null)}
          >
            {days.map((d, col) => {
              const work = prefs.workDays.includes(d.getDay());
              return (
                <div key={dayKey(d)} className={`qm-cal-tg-col ${work ? 'work' : ''}`}>
                  {work ? (
                    <div className="qm-cal-tg-workband" style={{ top: workStart * MIN_PX, height: Math.max(0, workEnd - workStart) * MIN_PX }} />
                  ) : null}
                  {perDay[col]?.map((seg) => {
                    const isDragging = drag && drag.kind !== 'create' && drag.started && drag.occ.occurrenceId === seg.occ.occurrenceId;
                    const w = 100 / seg.slot.cols;
                    const short = seg.e - seg.s <= 30;
                    return (
                      <div
                        key={seg.key}
                        role="button"
                        tabIndex={0}
                        aria-label={`${seg.occ.title || '(No title)'}, ${fmtTime(seg.span.start)} to ${fmtTime(seg.span.end)}`}
                        className={`qm-cal-ev ${short ? 'short' : ''} ${selectedId === seg.occ.occurrenceId ? 'sel' : ''} ${isDragging ? 'ghost' : ''} ${seg.occ.myResponse === 'tentative' || seg.occ.showAs === 'tentative' ? 'tentative' : ''} ${seg.occ.showAs === 'free' ? 'free' : ''}`}
                        style={{
                          top: seg.s * MIN_PX,
                          height: Math.max(18, (seg.e - seg.s) * MIN_PX - 2),
                          left: `calc(${seg.slot.col * w}% + 1px)`,
                          width: `calc(${w}% - 4px)`,
                          ['--qm-cal-c' as string]: colorVar(seg.occ.color),
                        }}
                        onPointerDown={(e) => onEventPointerDown(e, seg, 'move', col)}
                        onClick={(e) => {
                          if (suppressClick.current) return;
                          onOpen(seg.occ, e.currentTarget.getBoundingClientRect());
                        }}
                        onDoubleClick={() => onEdit(seg.occ)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onOpen(seg.occ, e.currentTarget.getBoundingClientRect());
                          }
                        }}
                      >
                        <span className="qm-cal-ev-title">
                          {seg.occ.title || '(No title)'}
                          {isRecurring(seg.occ) ? <Repeat size={11} aria-label="Recurring" /> : null}
                          {seg.occ.onlineMeetingUrl ? <Video size={11} aria-label="Online meeting" /> : null}
                        </span>
                        {!short ? (
                          <span className="qm-cal-ev-meta">
                            {fmtTime(seg.span.start)} – {fmtTime(seg.span.end)}
                            {seg.occ.location ? ` · ${seg.occ.location}` : ''}
                          </span>
                        ) : null}
                        <span
                          className="qm-cal-ev-resize"
                          aria-hidden
                          onPointerDown={(e) => onEventPointerDown(e, seg, 'resize', col)}
                        />
                      </div>
                    );
                  })}
                  {drag && drag.kind === 'create' && drag.col === col ? (
                    <div className="qm-cal-ev draft" style={{ top: drag.startMin * MIN_PX, height: (drag.endMin - drag.startMin) * MIN_PX - 2, left: 1, width: 'calc(100% - 4px)' }}>
                      <span className="qm-cal-ev-meta">
                        {fmtTime(addMinutes(startOfDay(d), drag.startMin))} – {fmtTime(addMinutes(startOfDay(d), drag.endMin))}
                      </span>
                    </div>
                  ) : null}
                  {drag && drag.kind !== 'create' && drag.started
                    ? (() => {
                        const s = drag.kind === 'move' ? addMinutes(addDays(drag.span.start, drag.deltaDays), drag.deltaMin) : drag.span.start;
                        let en = drag.kind === 'move' ? addMinutes(addDays(drag.span.end, drag.deltaDays), drag.deltaMin) : addMinutes(drag.span.end, drag.deltaMin);
                        if (en <= s) en = addMinutes(s, SNAP_MIN);
                        if (!sameDay(s, d)) return null;
                        const sm = minutesOfDay(s);
                        const em = sameDay(en, d) ? minutesOfDay(en) : 1440;
                        return (
                          <div
                            className="qm-cal-ev preview"
                            style={{ top: sm * MIN_PX, height: Math.max(18, (em - sm) * MIN_PX - 2), left: 1, width: 'calc(100% - 4px)', ['--qm-cal-c' as string]: colorVar(drag.occ.color) }}
                          >
                            <span className="qm-cal-ev-title">{drag.occ.title || '(No title)'}</span>
                            <span className="qm-cal-ev-meta">
                              {fmtTime(s)} – {fmtTime(en)}
                            </span>
                          </div>
                        );
                      })()
                    : null}
                  {col === todayCol ? (
                    <div className="qm-cal-now" style={{ top: nowMin * MIN_PX }} aria-hidden>
                      <span className="qm-cal-now-dot" />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
