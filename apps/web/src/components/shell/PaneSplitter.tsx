'use client';

import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { paneBounds, paneDelta, paneKey, panePreference, paneValue, type Pane } from './pane-size';

const labels = {
  folders: 'Folder pane width', right: 'Thread list width', bottom: 'Thread list height', dock: 'Quanty width',
};

export function useDockLayout() {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(min-width: 1280px)');
    const update = () => setWide(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return wide;
}

/** The splitter shares its grid cell with the pane. Only this component rerenders during a drag. */
export default function PaneSplitter({ pane }: { pane: Pane }) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; origin: number; size: number } | null>(null);
  const [available, setAvailable] = useState(0);
  const [preference, setPreference] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const horizontal = pane === 'bottom';
  const storageKey = `quantmail.view.split.${pane}`;
  const bounds = paneBounds(pane, available);
  const size = paneValue(bounds, preview ?? preference);

  useLayoutEffect(() => {
    try { setPreference(panePreference(window.localStorage.getItem(storageKey))); }
    catch { /* Private or restricted storage: resizing still works in memory. */ }
    const container = ref.current!.parentElement!;
    const sibling = pane === 'right' ? container.querySelector<HTMLElement>(':scope > .nav')
      : pane === 'bottom' ? container.querySelector<HTMLElement>(':scope > .qm-ribbon') : null;
    const measure = () => setAvailable(horizontal
      ? container.clientHeight - (sibling?.offsetHeight ?? 0)
      : container.clientWidth - (sibling?.offsetWidth ?? 0));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (sibling) observer.observe(sibling);
    return () => observer.disconnect();
  }, [pane, horizontal, storageKey]);

  useLayoutEffect(() => {
    const style = ref.current!.parentElement!.style;
    const variable = `--qm-size-${pane}`;
    if (available > 0) style.setProperty(variable, `${size}px`);
    return () => { style.removeProperty(variable); };
  }, [available, pane, size]);

  function commit(next: number | null) {
    setPreference(next);
    try {
      if (next === null) window.localStorage.removeItem(storageKey);
      else window.localStorage.setItem(storageKey, String(next));
    } catch { /* Storage is optional. */ }
  }
  const coordinate = (event: PointerEvent) => horizontal ? event.clientY : event.clientX;
  function move(event: PointerEvent) {
    const start = drag.current;
    if (!start || event.pointerId !== start.id) return;
    return paneValue(bounds, start.size + paneDelta(pane, coordinate(event) - start.origin));
  }
  function cancel() {
    drag.current = null;
    setPreview(null);
  }
  const arrows = horizontal ? 'Up/Down' : 'Left/Right';
  return (
    <div
      ref={ref}
      className={`qm-splitter qm-splitter-${pane}`}
      role="separator"
      aria-label={labels[pane]}
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-valuemin={bounds.min}
      aria-valuemax={bounds.max}
      aria-valuenow={size}
      aria-valuetext={`${size} pixels`}
      tabIndex={0}
      title={`${labels[pane]}: drag or use ${arrows} arrows. Shift for larger steps, Home/End for limits, Enter to reset.`}
      onKeyDown={(event) => {
        if (event.altKey || event.metaKey || event.ctrlKey) return;
        if (event.key === 'Escape' && drag.current) {
          event.preventDefault();
          cancel();
          return;
        }
        const next = paneKey(pane, event.key, event.shiftKey, size, bounds);
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
        commit(event.key === 'Enter' ? null : next);
      }}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        event.currentTarget.focus({ preventScroll: true });
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Synthetic or inactive pointer. */ }
        drag.current = { id: event.pointerId, origin: coordinate(event), size };
      }}
      onPointerMove={(event) => {
        const next = move(event);
        if (next !== undefined) setPreview(next);
      }}
      onPointerUp={(event) => {
        const next = move(event);
        if (next === undefined) return;
        if (next !== drag.current?.size) commit(next);
        cancel();
      }}
      onLostPointerCapture={(event) => { if (event.pointerId === drag.current?.id) cancel(); }}
      onPointerCancel={(event) => { if (event.pointerId === drag.current?.id) cancel(); }}
    />
  );
}
