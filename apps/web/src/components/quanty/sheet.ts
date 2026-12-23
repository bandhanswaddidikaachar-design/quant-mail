/**
 * Pure logic for the phone Quanty bottom sheet (Wave 66). No React, no DOM.
 * The component feeds it numbers (viewport height, drag distance, velocity) and renders the result.
 */

export type SheetSnap = 'closed' | 'half' | 'full';
export type OpenSnap = Exclude<SheetSnap, 'closed'>;

/** The sheet exists at this width and below; wider screens keep the overlay or the dock. */
export const SHEET_QUERY = '(max-width: 767px)';

/** Gap kept above a full-height sheet so the status bar and the scrim edge stay visible. */
export const FULL_TOP_GAP = 12;
/** Fraction of the visible viewport used by the half state. */
export const HALF_FRACTION = 0.5;
/** Movement below this many pixels is a tap, not a drag. */
export const TAP_SLOP_PX = 8;
/** A release faster than this (px per ms) is a flick and ignores the nearest-snap rule. */
export const FLICK_VELOCITY = 0.6;
/** Dragging the sheet below this share of the half height closes it. */
export const CLOSE_SHARE = 0.5;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Height in px of a snap state inside a visible viewport of `viewportH` px. */
export function sheetHeight(snap: SheetSnap, viewportH: number): number {
  const vh = Math.max(0, viewportH);
  if (snap === 'closed') return 0;
  if (snap === 'half') return Math.round(vh * HALF_FRACTION);
  return Math.max(Math.round(vh * HALF_FRACTION), vh - FULL_TOP_GAP);
}

export interface ReleaseInput {
  from: OpenSnap;
  /** Total pointer travel in px; positive means the finger moved down. */
  dragPx: number;
  /** Release velocity in px per ms; positive means downward. */
  velocity: number;
  viewportH: number;
}

/** The snap state a drag ends in. */
export function resolveRelease({ from, dragPx, velocity, viewportH }: ReleaseInput): SheetSnap {
  if (!Number.isFinite(dragPx) || !Number.isFinite(velocity) || viewportH <= 0) return from;
  if (Math.abs(dragPx) < TAP_SLOP_PX) return from;
  if (Math.abs(velocity) >= FLICK_VELOCITY) {
    if (velocity > 0) return from === 'full' ? 'half' : 'closed';
    return 'full';
  }
  const half = sheetHeight('half', viewportH);
  const full = sheetHeight('full', viewportH);
  const current = clamp(sheetHeight(from, viewportH) - dragPx, 0, full);
  if (current < half * CLOSE_SHARE) return 'closed';
  return Math.abs(current - half) <= Math.abs(current - full) ? 'half' : 'full';
}

/** Live height while a finger is down: follows the drag, never above full and never below 0. */
export function dragHeight(from: OpenSnap, dragPx: number, viewportH: number): number {
  if (!Number.isFinite(dragPx)) return sheetHeight(from, viewportH);
  return clamp(sheetHeight(from, viewportH) - dragPx, 0, sheetHeight('full', viewportH));
}

/**
 * While the on-screen keyboard is open the half state would leave the composer under it, so the sheet
 * shows as full. The chosen snap is not changed: closing the keyboard returns to the chosen state.
 */
export function effectiveSnap<S extends SheetSnap>(snap: S, keyboardOpen: boolean): S | 'full' {
  return (keyboardOpen && snap === 'half' ? 'full' : snap) as S | 'full';
}

export interface DragSample {
  y: number;
  t: number;
}

/**
 * Frame of the phone overlay: it covers exactly the visible area, not the layout viewport. With the
 * keyboard open or the page scrolled by the browser chrome, `offsetTop` is not 0 and the layout viewport
 * is taller than what the user sees, so a bottom-anchored sheet would sit below the visible bottom.
 */
export function sheetFrame(viewport: { top: number; height: number }): { top: number; height: number } {
  const top = Number.isFinite(viewport.top) ? Math.max(0, Math.round(viewport.top)) : 0;
  const height = Number.isFinite(viewport.height) ? Math.max(0, Math.round(viewport.height)) : 0;
  return { top, height };
}

/**
 * Samples for a release: the pointerup position and time are the last sample. A finger that moved fast
 * and then paused before lifting then reads as slow, not as the earlier flick.
 */
export function withRelease(samples: readonly DragSample[], y: number, t: number): DragSample[] {
  if (!Number.isFinite(y) || !Number.isFinite(t)) return [...samples];
  return [...samples, { y, t }];
}

/**
 * Vertical release velocity in px per ms (positive is downward), measured over the last `windowMs`
 * of pointer samples so a pause before lifting the finger reads as zero, not as the earlier swipe.
 */
export function releaseVelocity(samples: readonly DragSample[], windowMs = 100): number {
  const last = samples[samples.length - 1];
  if (!last || samples.length < 2) return 0;
  let first = last;
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    const sample = samples[i];
    if (!sample || last.t - sample.t > windowMs) break;
    first = sample;
  }
  const dt = last.t - first.t;
  if (!(dt > 0)) return 0;
  const v = (last.y - first.y) / dt;
  return Number.isFinite(v) ? v : 0;
}

/** Heuristic for the keyboard: the visual viewport is much shorter than the layout viewport. */
export function keyboardIsOpen(layoutH: number, visualH: number): boolean {
  return layoutH > 0 && visualH > 0 && layoutH - visualH > 120;
}

export type HandleKey = 'Enter' | ' ' | 'Spacebar' | 'ArrowUp' | 'ArrowDown';

/** Keyboard action for the drag handle: the next snap, or null for no change. Escape is handled by the dialog. */
export function handleKeyTarget(key: string, snap: OpenSnap): OpenSnap | null {
  switch (key) {
    case 'Enter':
    case ' ':
    case 'Spacebar':
      return snap === 'half' ? 'full' : 'half';
    case 'ArrowUp':
      return snap === 'half' ? 'full' : null;
    case 'ArrowDown':
      return snap === 'full' ? 'half' : null;
    default:
      return null;
  }
}

/** Accessible name of the handle for the current state. */
export function handleLabel(snap: OpenSnap): string {
  return snap === 'half' ? 'Expand Quanty' : 'Collapse Quanty';
}

/** Value announced for the handle (aria-valuetext). */
export function handleValueText(snap: OpenSnap): string {
  return snap === 'half' ? 'Half screen' : 'Full screen';
}

/** Grow to full when a real answer arrives (not an error or a Stop note), as in the Gmail sheet reference. */
export function snapAfterTurns(snap: OpenSnap, prevCount: number, nextCount: number, last: { role: string; error?: boolean } | undefined): OpenSnap {
  if (snap !== 'half' || nextCount <= prevCount || !last) return snap;
  return last.role === 'assistant' && !last.error ? 'full' : snap;
}

/* ---------------------------------------------------------------- MCP status */

export type McpStatusKind = 'checking' | 'connected' | 'not-connected';

export interface McpStatus {
  kind: McpStatusKind;
  label: string;
}

export interface McpProbe {
  /** `idle` until a probe starts; `loading` while it runs. */
  phase: 'idle' | 'loading' | 'done';
  ok?: boolean;
  /** Number of tools returned by an authenticated tools/list. */
  toolCount?: number;
}

/**
 * "Connected" needs a real successful authenticated call that returned at least one tool.
 * Any failure, a zero-tool answer, or no probe yet never reads as connected.
 */
export function deriveMcpStatus(probe: McpProbe): McpStatus {
  if (probe.phase !== 'done') return { kind: 'checking', label: 'Checking connection' };
  const count = probe.toolCount;
  if (probe.ok === true && typeof count === 'number' && Number.isInteger(count) && count > 0) {
    return { kind: 'connected', label: `Connected \u00b7 ${count} ${count === 1 ? 'tool' : 'tools'}` };
  }
  return { kind: 'not-connected', label: 'Not connected' };
}

/** Counts tools from a tools/list result without trusting its shape. */
export function toolCountOf(result: unknown): number {
  if (!result || typeof result !== 'object') return 0;
  const tools = (result as { tools?: unknown }).tools;
  return Array.isArray(tools) ? tools.length : 0;
}
