import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequestAbort, isAbortError } from '../apps/mobile/src/lib/request-abort.js';

describe('native request abort helper', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('aborts when the caller signal aborts, and is not reported as a timeout', () => {
    const caller = new AbortController();
    const abort = createRequestAbort(15000, caller.signal);
    expect(abort.signal.aborted).toBe(false);
    caller.abort();
    expect(abort.signal.aborted).toBe(true);
    expect(abort.timedOut()).toBe(false);
    abort.dispose();
  });

  it('aborts on timeout and reports it as a timeout', () => {
    const abort = createRequestAbort(1000);
    vi.advanceTimersByTime(999);
    expect(abort.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(abort.signal.aborted).toBe(true);
    expect(abort.timedOut()).toBe(true);
    abort.dispose();
  });

  it('starts aborted when the caller signal is already aborted', () => {
    const caller = new AbortController();
    caller.abort();
    const abort = createRequestAbort(1000, caller.signal);
    expect(abort.signal.aborted).toBe(true);
    expect(abort.timedOut()).toBe(false);
    abort.dispose();
  });

  it('dispose clears the timer and detaches the caller listener', () => {
    const caller = new AbortController();
    const removed = vi.spyOn(caller.signal, 'removeEventListener');
    const abort = createRequestAbort(1000, caller.signal);
    abort.dispose();
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(abort.signal.aborted).toBe(false);
    caller.abort();
    expect(abort.signal.aborted).toBe(false);
  });

  it('works without a caller signal and leaves no timer after dispose', () => {
    const abort = createRequestAbort(1000);
    expect(vi.getTimerCount()).toBe(1);
    abort.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recognizes abort errors from fetch', () => {
    expect(isAbortError(new DOMException('x', 'AbortError'))).toBe(true);
    expect(isAbortError(Object.assign(new Error('Aborted'), { name: 'AbortError' }))).toBe(true);
    expect(isAbortError(new Error('Network request failed'))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });
});
