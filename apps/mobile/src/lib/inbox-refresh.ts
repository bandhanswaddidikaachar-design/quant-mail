export type RefreshReason = 'focus' | 'foreground' | 'pull' | 'sync';

/** One pass for concurrent triggers. A navigation return invalidates even a recently loaded inbox. */
export function createInboxRefresh(now = Date.now) {
  let running: Promise<void> | undefined;
  let lastSuccess = -Infinity;
  let generation = 0;
  let started = 0;
  function run(reason: RefreshReason, load: (current: () => boolean) => Promise<boolean>): Promise<void> {
    const ticket = generation;
    const current = () => ticket === generation;
    if (running) {
      if (started === ticket) return running;
      // Another screen may have changed the account while the last pass was pending.
      const afterBlur = () => current() ? run(reason, load) : undefined;
      return running.then(afterBlur, afterBlur);
    }
    if (reason === 'foreground' && now() - lastSuccess < 15_000) return Promise.resolve();
    started = ticket;
    lastSuccess = -Infinity;
    running = load(current).then((success) => {
      if (current() && success) lastSuccess = now();
    }).finally(() => { running = undefined; });
    return running;
  }
  return {
    get pending() { return !!running; },
    invalidate() { generation++; lastSuccess = -Infinity; },
    run,
  };
}
