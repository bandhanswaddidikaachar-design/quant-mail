export type Pane = 'folders' | 'right' | 'bottom' | 'dock';
export type Bounds = { min: number; max: number; initial: number };

export function panePreference(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const size = Number(raw);
  return Number.isSafeInteger(size) && size > 0 ? size : null;
}

/** Budget from the outside in: dock, folders, list. Never persist viewport clamps. */
export function paneBounds(pane: Pane, available: number): Bounds {
  const span = Math.max(0, Math.floor(available));
  switch (pane) {
    case 'dock': // Keep room for the app rail, default folders, list and reader.
      return { min: 320, max: Math.max(320, Math.min(520, span - 920)), initial: 360 };
    case 'folders':
      return { min: 200, max: Math.max(200, Math.min(340, span - 640)), initial: 228 };
    case 'right': // Span excludes the folder pane (including when hidden).
      return { min: 300, max: Math.max(300, Math.min(760, span - 340)), initial: Math.round(span * 0.45) };
    case 'bottom': { // Excludes the ribbon. Short windows share the space proportionally.
      const min = Math.min(180, Math.floor(span * 0.4));
      return { min, max: span - Math.min(220, Math.ceil(span * 0.45)), initial: Math.round(span / 2.2) };
    }
  }
}

export function paneValue(bounds: Bounds, size: number | null): number {
  const requested = size !== null && Number.isFinite(size) ? Math.round(size) : bounds.initial;
  return Math.min(bounds.max, Math.max(bounds.min, requested));
}

/** Dock grows leftwards. Home/End refer to the controlled pane's size. */
export function paneDelta(pane: Pane, distance: number): number {
  return pane === 'dock' ? -distance : distance;
}

export function paneKey(pane: Pane, key: string, shift: boolean, current: number, bounds: Bounds): number | undefined {
  if (key === 'Home') return bounds.min;
  if (key === 'End') return bounds.max;
  if (key === 'Enter') return paneValue(bounds, null);
  const decrement = pane === 'bottom' ? 'ArrowUp' : 'ArrowLeft';
  const increment = pane === 'bottom' ? 'ArrowDown' : 'ArrowRight';
  if (key !== decrement && key !== increment) return undefined;
  const step = shift ? 40 : 8;
  return paneValue(bounds, current + paneDelta(pane, key === increment ? step : -step));
}
