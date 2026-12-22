export type ThreadAction = 'toggleRead' | 'toggleFlag' | 'togglePin' | 'archive' | 'trash' | 'snooze';
export interface SwipePrefs {
  left: ThreadAction[];
  right: ThreadAction[];
}

export const SWIPE_PREFS_KEY = 'quantmail.swipePrefs';
export const DEFAULT_SWIPE_PREFS: SwipePrefs = { left: ['archive'], right: ['toggleRead'] };
export const SWIPE_THRESHOLD = 96;
export const LONG_SWIPE_THRESHOLD = 164;

function actionFor(value: unknown): ThreadAction | null {
  if (typeof value !== 'string') return null;
  const key = value.toLowerCase().replace(/[^a-z]/g, '');
  if (key === 'archive' || key === 'snooze') return key;
  if (key === 'trash' || key === 'delete') return 'trash';
  if (['read', 'unread', 'markread', 'markunread', 'toggleread', 'readtoggle'].includes(key)) return 'toggleRead';
  if (['star', 'starred', 'flag', 'toggleflag', 'togglestar'].includes(key)) return 'toggleFlag';
  if (['pin', 'unpin', 'pinned', 'togglepin'].includes(key)) return 'togglePin';
  return null;
}

function side(value: unknown, fallback: ThreadAction[]): ThreadAction[] {
  if (value === undefined) return fallback;
  const [first, second] = Array.isArray(value) ? value : [value];
  const short = actionFor(first);
  const long = actionFor(second);
  // Never promote a destructive long action if the primary is disabled or unsupported.
  if (!short) return [];
  return long && long !== short ? [short, long] : [short];
}

export function resolveSwipePrefs(raw: unknown): SwipePrefs {
  if (!raw || typeof raw !== 'object') return DEFAULT_SWIPE_PREFS;
  const record = raw as Record<string, unknown>;
  return { left: side(record.left, DEFAULT_SWIPE_PREFS.left), right: side(record.right, DEFAULT_SWIPE_PREFS.right) };
}

/** One distance decision for both the visible action and release. A cancellation is never armed. */
export function resolveSwipe<T>(left: readonly T[], right: readonly T[], dx: number, cancelled = false) {
  const distance = Math.abs(dx);
  const actions = dx < 0 ? left : right;
  const preview = cancelled || !distance || !Number.isFinite(distance) ? null
    : (distance >= LONG_SWIPE_THRESHOLD ? actions[1] : undefined) ?? actions[0] ?? null;
  return { preview, commit: distance >= SWIPE_THRESHOLD ? preview : null };
}
