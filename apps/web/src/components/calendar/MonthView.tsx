'use client';

/** Month view: 6-week grid, event chips per day, "+N more" opens the day. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CalendarPrefs, EventOccurrence } from '@/lib/api-calendar';
import {
  colorVar,
  dayKey,
  fmtDate,
  fmtTime,
  isAllDayRow,
  occurrenceSpan,
  overlapsDay,
  sameDay,
  weekdayShort,
} from './cal-utils';

interface MonthViewProps {
  days: Date[];
  anchor: Date;
  occurrences: EventOccurrence[];
  prefs: CalendarPrefs;
  now: Date;
  selectedId: string | null;
  onOpen: (occ: EventOccurrence, anchor: DOMRect) => void;
  onEdit: (occ: EventOccurrence) => void;
  onCreateDay: (day: Date, anchor: DOMRect) => void;
  onShowDay: (day: Date) => void;
}

const CHIP_H = 22;

export function MonthView({ days, anchor, occurrences, prefs, now, selectedId, onOpen, onEdit, onCreateDay, onShowDay }: MonthViewProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [maxChips, setMaxChips] = useState(3);

  useEffect(() => {
    const el = gridRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const cell = el.querySelector<HTMLElement>('.qm-cal-month-cell');
      if (!cell) return;
      const avail = cell.clientHeight - 28;
      setMaxChips(Math.max(1, Math.floor(avail / CHIP_H)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The grid element survives Next/Previous, so without this a month opens at the old scroll offset,
  // which looks like a grid that is stuck scrolled down. Each new range starts at its first week.
  const firstKey = days[0] ? dayKey(days[0]) : '';
  useEffect(() => {
    const el = gridRef.current;
    if (el) el.scrollTop = 0;
  }, [firstKey]);

  const byDay = useMemo(() => {
    const map = new Map<string, { occ: EventOccurrence; allDay: boolean; start: Date }[]>();
    for (const occ of occurrences) {
      const span = occurrenceSpan(occ);
      const allDay = isAllDayRow(span);
      for (const d of days) {
        if (!overlapsDay(span, d)) continue;
        const k = dayKey(d);
        const list = map.get(k) ?? [];
        list.push({ occ, allDay, start: span.start });
        map.set(k, list);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.getTime() - b.start.getTime());
    }
    return map;
  }, [occurrences, days]);

  return (
    <div className="qm-cal-month">
      <div className="qm-cal-month-dows">
        {Array.from({ length: 7 }, (_, i) => (
          <span key={i}>{weekdayShort((prefs.weekStart + i) % 7)}</span>
        ))}
      </div>
      <div className="qm-cal-month-grid" ref={gridRef}>
        {days.map((d) => {
          const k = dayKey(d);
          const list = byDay.get(k) ?? [];
          const overflow = list.length > maxChips;
          const shown = overflow ? list.slice(0, Math.max(0, maxChips - 1)) : list;
          const hidden = list.length - shown.length;
          const today = sameDay(d, now);
          const out = d.getMonth() !== anchor.getMonth();
          return (
            <div
              key={k}
              className={`qm-cal-month-cell ${out ? 'out' : ''} ${today ? 'today' : ''}`}
              onClick={(e) => {
                if (e.target === e.currentTarget) onCreateDay(d, e.currentTarget.getBoundingClientRect());
              }}
              onDoubleClick={(e) => {
                if (e.target === e.currentTarget) onShowDay(d);
              }}
            >
              <button type="button" className="qm-cal-month-num" onClick={() => onShowDay(d)} aria-label={fmtDate(d, { weekday: 'long', month: 'long', day: 'numeric' })}>
                {d.getDate() === 1 ? fmtDate(d, { month: 'short', day: 'numeric' }) : d.getDate()}
              </button>
              {shown.map(({ occ, allDay, start }) => (
                <button
                  key={occ.occurrenceId}
                  type="button"
                  className={`qm-cal-chip ${allDay ? '' : 'timed'} ${selectedId === occ.occurrenceId ? 'sel' : ''}`}
                  style={{ ['--qm-cal-c' as string]: colorVar(occ.color) }}
                  onClick={(e) => onOpen(occ, e.currentTarget.getBoundingClientRect())}
                  onDoubleClick={() => onEdit(occ)}
                >
                  {allDay ? null : <span className="qm-cal-chip-dot" aria-hidden />}
                  {allDay ? null : <span className="qm-cal-chip-time">{fmtTime(start)}</span>}
                  <span className="qm-cal-chip-title">{occ.title || '(No title)'}</span>
                </button>
              ))}
              {hidden > 0 ? (
                <button type="button" className="qm-cal-more" onClick={() => onShowDay(d)}>
                  +{hidden} more
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
