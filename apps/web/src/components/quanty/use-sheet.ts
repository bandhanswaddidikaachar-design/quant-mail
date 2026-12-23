'use client';

import { useEffect, useRef, useState } from 'react';
import { mcpJsonRpc } from '@/lib/api-mcp';
import { SHEET_QUERY, keyboardIsOpen, toolCountOf, type McpProbe } from './sheet';

/** True at phone widths, where the assistant is a bottom sheet instead of the side overlay or dock. */
export function useSheetMode(): boolean {
  const [match, setMatch] = useState(() => typeof window !== 'undefined' && window.matchMedia(SHEET_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(SHEET_QUERY);
    const update = () => setMatch(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return match;
}

export interface SheetViewport {
  /** Height of the visible area in px (shrinks when the on-screen keyboard opens). */
  height: number;
  /** Distance from the top of the layout viewport to the visible area. */
  top: number;
  keyboardOpen: boolean;
}

function readViewport(): SheetViewport {
  const visual = window.visualViewport;
  const layout = window.innerHeight;
  const height = Math.round(visual ? visual.height : layout);
  return { height, top: Math.round(visual?.offsetTop ?? 0), keyboardOpen: keyboardIsOpen(layout, height) };
}

/** Tracks the visual viewport while the sheet is shown, so the composer stays above the keyboard. */
export function useSheetViewport(enabled: boolean): SheetViewport {
  const [viewport, setViewport] = useState<SheetViewport>(() =>
    typeof window === 'undefined' ? { height: 0, top: 0, keyboardOpen: false } : readViewport(),
  );
  useEffect(() => {
    if (!enabled) return;
    const update = () => {
      const next = readViewport();
      setViewport((cur) => (cur.height === next.height && cur.top === next.top && cur.keyboardOpen === next.keyboardOpen ? cur : next));
    };
    update();
    const visual = window.visualViewport;
    window.addEventListener('resize', update);
    visual?.addEventListener('resize', update);
    visual?.addEventListener('scroll', update);
    return () => {
      window.removeEventListener('resize', update);
      visual?.removeEventListener('resize', update);
      visual?.removeEventListener('scroll', update);
    };
  }, [enabled]);
  return viewport;
}

/**
 * One authenticated MCP `tools/list` per time the sheet opens (this hook lives as long as the open panel).
 * `mcpJsonRpc` has no abort signal, so a late answer after close is dropped with a mounted flag instead.
 * Only the tool count is kept: no keys, no tool names, nothing is stored.
 */
export function useMcpProbe(enabled: boolean): McpProbe {
  const [probe, setProbe] = useState<McpProbe>({ phase: 'idle' });
  const started = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;
    setProbe({ phase: 'loading' });
    void mcpJsonRpc<{ tools?: unknown[] }>('tools/list')
      .then((out) => {
        if (alive.current) setProbe({ phase: 'done', ok: out.ok, toolCount: toolCountOf(out.result) });
      })
      .catch(() => {
        if (alive.current) setProbe({ phase: 'done', ok: false });
      });
  }, [enabled]);
  return probe;
}
