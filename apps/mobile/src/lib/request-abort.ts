/**
 * Request cancellation for the native API client. Pure (no React Native imports) so vitest can load it.
 *
 * Hermes has no AbortSignal.any, so a caller signal is linked by hand. The returned signal aborts
 * on the first of: the caller aborting, or the timeout elapsing. `dispose()` must run in `finally`
 * so the timer and the caller-signal listener never leak.
 */
export interface RequestAbort {
  signal: AbortSignal;
  /** True only when the timeout, not the caller, ended the request. */
  timedOut: () => boolean;
  dispose: () => void;
}

export function createRequestAbort(timeoutMs: number, external?: AbortSignal): RequestAbort {
  const controller = new AbortController();
  let didTimeOut = false;
  const timer = setTimeout(() => {
    didTimeOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();

  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeOut,
    dispose: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
    },
  };
}

/** True for the error fetch rejects with after an abort (DOMException or RN's plain Error). */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}
