import { describe, expect, it, vi } from 'vitest';
import { createInboxRefresh } from '../apps/mobile/src/lib/inbox-refresh.js';

describe('native inbox refresh', () => {
  it('shares one pending pass for pull, focus, foreground and toolbar sync', async () => {
    const refresh = createInboxRefresh();
    const load = vi.fn(async () => true);
    const first = refresh.run('pull', load);
    expect(refresh.pending).toBe(true);
    for (const reason of ['pull', 'sync', 'foreground', 'focus'] as const) {
      expect(refresh.run(reason, load)).toBe(first);
    }
    await first;
    expect(load).toHaveBeenCalledTimes(1);
    expect(refresh.pending).toBe(false);
  });

  it('skips a fresh foreground notification but not a return from settings or a manual pull', async () => {
    let now = 1000;
    const refresh = createInboxRefresh(() => now);
    const load = vi.fn(async () => true);
    await refresh.run('focus', load);
    await refresh.run('foreground', load);
    expect(load).toHaveBeenCalledTimes(1);
    await refresh.run('focus', load);
    await refresh.run('pull', load);
    now += 15_000;
    await refresh.run('foreground', load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('runs a fresh pass after blur without overlapping or committing obsolete work', async () => {
    const refresh = createInboxRefresh();
    const commits: string[] = [];
    const old = refresh.run('pull', async (current) => {
      await Promise.resolve();
      if (current()) commits.push('old');
      return true;
    });
    refresh.invalidate();
    const reload = vi.fn(async () => { commits.push('new'); return true; });
    const next = refresh.run('focus', reload);
    const repeated = refresh.run('foreground', reload);
    expect(reload).not.toHaveBeenCalled();
    await Promise.all([old, next, repeated]);
    expect(commits).toEqual(['new']);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not suppress retry after a soft failure or rejection', async () => {
    const refresh = createInboxRefresh();
    await refresh.run('focus', async () => false);
    await expect(refresh.run('foreground', async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(refresh.pending).toBe(false);
    const load = vi.fn(async () => true);
    await refresh.run('pull', load);
    expect(load).toHaveBeenCalledOnce();
  });

  it('reconciles immediately on focus return after Settings, Compose or Thread blurs the inbox', async () => {
    let now = 5_000;
    const refresh = createInboxRefresh(() => now);
    const load = vi.fn(async () => true);
    await refresh.run('focus', load);
    // Returning from Settings/Compose/Thread invalidates on blur, then triggers focus within <15s.
    refresh.invalidate();
    now += 200;
    await refresh.run('focus', load);
    // Even an immediate foreground wake after blur must reconcile rather than throttling.
    refresh.invalidate();
    now += 200;
    await refresh.run('foreground', load);
    expect(load).toHaveBeenCalledTimes(3);
  });
});
