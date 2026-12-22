import type { QuantyChatSuccess, QuantyIntent } from '@/lib/api-ai';

export interface QuantyThreadContext {
  threadId: string;
  subject: string;
}

export interface QuantyChatTurn extends Partial<Omit<QuantyChatSuccess, 'ok' | 'reply'>> {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  intent?: QuantyIntent;
  /** Thread that was open when the turn was sent. Each turn keeps its own, later thread changes never rewrite it. */
  thread?: QuantyThreadContext | null;
  /** Epoch ms when the turn was created; used to stop offering expired cleanup approvals. */
  createdAt?: number;
  error?: boolean;
  /** The user pressed Stop (or closed the panel) while this prompt was in flight. */
  stopped?: boolean;
}

export interface QuantySessionState<Turn> {
  turns: Turn[];
  /** Turn id to saved draft id, so a restored conversation cannot save the same draft twice. */
  savedDrafts: Record<string, string>;
}

export function emptyQuantySession<Turn>(): QuantySessionState<Turn> {
  return { turns: [], savedDrafts: {} };
}

/**
 * Account/login-scoped conversation store, held in memory only (nothing goes to web storage).
 * A thread or module change never changes the key, so the account's conversation survives
 * navigation and closing the panel. Activating a different key (another account, or a new
 * sign-in) replaces the state, so returning to an earlier account cannot resurrect its turns.
 * Writes addressed to an inactive key are ignored, which drops late responses.
 *
 * `activate` deliberately does not notify: it runs while the drawer renders, and subscribers
 * of the previous key are unmounted by the same render (the drawer is keyed by the session key).
 */
export function createQuantySessionStore<Turn>() {
  const empty = emptyQuantySession<Turn>();
  let activeKey: string | null = null;
  let state: QuantySessionState<Turn> = empty;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    currentKey() {
      return activeKey;
    },
    snapshot(key: string): QuantySessionState<Turn> {
      return key === activeKey ? state : empty;
    },
    activate(key: string) {
      if (key === activeKey) return;
      activeKey = key;
      state = emptyQuantySession<Turn>();
    },
    update(key: string, recipe: (current: QuantySessionState<Turn>) => QuantySessionState<Turn>): boolean {
      if (key !== activeKey) return false;
      const next = recipe(state);
      if (next !== state) {
        state = next;
        emit();
      }
      return true;
    },
    clear(key: string): boolean {
      if (key !== activeKey) return false;
      state = emptyQuantySession<Turn>();
      emit();
      return true;
    },
    /** Forget everything, for example on sign-out. */
    reset() {
      activeKey = null;
      state = empty;
      emit();
    },
  };
}

/**
 * Account-scoped by design. The session token makes a new sign-in start clean even when the
 * same account is picked again. Thread and module are deliberately absent: they are context
 * for a turn, not a reason to erase the account's conversation. The key lives in memory only.
 */
export function quantySessionKey(accountId?: string | null, sessionToken?: string | null): string {
  return `${accountId?.trim() || 'default'}::${sessionToken?.trim() || 'signed-out'}`;
}

let turnSequence = 0;
/** Monotonic across drawer remounts so preserved turns never collide with new turn keys. */
export function nextQuantyTurnId(): string {
  turnSequence += 1;
  return `turn-${turnSequence}`;
}

export const quantySessions = createQuantySessionStore<QuantyChatTurn>();

/** Messages sent to the assistant: no error or stopped placeholders, and the last one is the user's. */
export function requestMessages(turns: readonly QuantyChatTurn[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  return turns.filter((t) => !t.error).map(({ role, content }) => ({ role, content }));
}

/** History to keep before re-sending after an error or Stop: drops trailing error turns and the prompt they answer. */
export function retryBase<Turn extends { role: string; error?: boolean }>(turns: readonly Turn[]): Turn[] {
  let end = turns.length;
  while (end > 0 && turns[end - 1]!.error) end -= 1;
  if (end > 0 && turns[end - 1]!.role === 'user') end -= 1;
  return turns.slice(0, end);
}

/** True when the user turn at `index` was asked about a different thread than the previous user turn. */
export function contextChanged(turns: readonly QuantyChatTurn[], index: number): boolean {
  const turn = turns[index];
  if (!turn || turn.role !== 'user') return false;
  for (let i = index - 1; i >= 0; i -= 1) {
    const before = turns[i]!;
    if (before.role !== 'user') continue;
    return (before.thread?.threadId ?? null) !== (turn.thread?.threadId ?? null);
  }
  return false;
}

/**
 * Keyboard and landmark behavior for each placement. It follows the CURRENT placement, so resizing across
 * the dock breakpoint while the panel is open swaps the trap and the Escape owner immediately.
 * Overlay: the shared dialog hook traps Tab and owns Escape. Dock: no trap, the panel owns Escape.
 */
export function panelMode(docked: boolean) {
  return {
    role: docked ? ('region' as const) : ('dialog' as const),
    modal: !docked,
    trapFocus: !docked,
    panelOwnsEscape: docked,
  };
}

/**
 * The dialog hook moves focus when it activates (to the Close button) and restores the opener when it
 * deactivates. Across a placement change that would pull focus off the control the user was using.
 * Returns the element to re-focus, or null when none was tracked, it is gone, or it left the panel.
 */
export function focusToRestore<T extends { isConnected: boolean }>(
  lastFocusedInPanel: T | null,
  stillInPanel: (el: T) => boolean,
): T | null {
  const el = lastFocusedInPanel;
  if (!el || !el.isConnected || !stillInPanel(el)) return null;
  return el;
}

/** Turns that render a review card (cleanup, meeting, reply-file, detected events) with local, one-shot state. */
export function hasReviewCards(turn: Pick<QuantyChatTurn, 'intent' | 'candidates' | 'detectedEvents' | 'error' | 'role'>): boolean {
  if (turn.role !== 'assistant' || turn.error) return false;
  return (turn.intent === 'cleanup' && !!turn.candidates?.length) ||
    turn.intent === 'reply-file' || turn.intent === 'meeting' || !!turn.detectedEvents?.length;
}

/**
 * Review cards keep "already archived / saved / created" in component state, which does not survive
 * closing the panel. Showing them again would offer the same write a second time, so only turns created
 * while the current panel instance is open (`liveTurnIds`) render their cards. Older turns keep the
 * reply text and ask the user to run the shortcut again.
 */
export function staleReviewCards(
  turn: Pick<QuantyChatTurn, 'id' | 'intent' | 'candidates' | 'detectedEvents' | 'error' | 'role'>,
  liveTurnIds: ReadonlySet<string>,
): boolean {
  return hasReviewCards(turn) && !liveTurnIds.has(turn.id);
}

/**
 * Unmount rule for the shared store. Only signing out wipes it. An unmount while the session token is
 * still present (a Strict Mode replay, a remount) keeps the conversation; an account or sign-in change
 * is handled by `activate` with a different key.
 */
export function releaseQuantySession(
  store: Pick<ReturnType<typeof createQuantySessionStore>, 'reset'>,
  signedIn: boolean,
): void {
  if (!signedIn) store.reset();
}

/** Server previews expire after 10 minutes (src/quanty-workspace.ts APPROVAL_TTL_MS); stop offering them a minute early. */
export const CLEANUP_APPROVAL_UI_MS = 9 * 60_000;
export function liveApprovalId(turn: Pick<QuantyChatTurn, 'approvalId' | 'createdAt'>, now: number): string | undefined {
  if (!turn.approvalId) return undefined;
  if (typeof turn.createdAt === 'number' && now - turn.createdAt >= CLEANUP_APPROVAL_UI_MS) return undefined;
  return turn.approvalId;
}
