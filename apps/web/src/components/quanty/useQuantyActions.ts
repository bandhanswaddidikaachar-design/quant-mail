import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** One synchronous gate for chat, write actions and composer handoffs in a drawer session. */
export function useQuantyActions() {
  const current = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const invalidate = useCallback(() => {
    current.current?.abort();
    current.current = null;
  }, []);
  useLayoutEffect(() => invalidate, [invalidate]);

  const cancel = useCallback(() => {
    invalidate();
    setPending(null);
  }, [invalidate]);

  const run = useCallback(async (
    key: string,
    work: (signal: AbortSignal) => Promise<void>,
    onError: (cause: unknown) => void,
  ) => {
    if (current.current) return;
    const ticket = new AbortController();
    current.current = ticket;
    setPending(key);
    try {
      await work(ticket.signal);
    } catch (cause) {
      if (current.current === ticket) onError(cause);
    } finally {
      if (current.current === ticket) {
        current.current = null;
        setPending(null);
      }
    }
  }, []);
  return { pending, cancel, run };
}

export type QuantyActions = ReturnType<typeof useQuantyActions>;

/** Debounce lookups and never offer results from a different query or unmounted turn. */
export function usePicker<T>(query: string, search: (q: string) => Promise<T[]>, enabled: boolean) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ query: string; rows: T[]; failed: boolean; attempt: number }>();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void search(query.trim()).then((rows) => {
        if (live) setResult({ query, rows, failed: false, attempt });
      }).catch(() => {
        if (live) setResult({ query, rows: [], failed: true, attempt });
      });
    }, 220);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, search, enabled, attempt]);
  const current = enabled && result?.query === query && result.attempt === attempt ? result : undefined;
  return {
    rows: current?.rows ?? [], loading: enabled && !current, failed: current?.failed,
    retry: () => setAttempt((n) => n + 1),
  };
}
