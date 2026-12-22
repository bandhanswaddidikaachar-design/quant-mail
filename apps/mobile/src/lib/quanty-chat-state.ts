/**
 * Pure conversation state helpers for the native Quanty chat modal.
 * Keeps Retry, New chat, error filtering and source toggles testable without React Native.
 */
import type { QuantyChatMessage, QuantyIntent } from './quanty-chat';

export interface QuantyChatTurnLike extends QuantyChatMessage {
  id: string;
  intent?: QuantyIntent;
  failed?: boolean;
}

export interface QuantyLastPrompt {
  text: string;
  intent?: QuantyIntent;
}

export interface QuantyChatState<T extends QuantyChatTurnLike = QuantyChatTurnLike> {
  turns: T[];
  input: string;
  sending: boolean;
  error: string | null;
  errorRetryable: boolean;
  /** The user pressed Stop: show a neutral notice with Retry, not an error alert. */
  stopped: boolean;
  copiedKey: string | null;
  expandedSources: Record<string, boolean>;
  lastPrompt: QuantyLastPrompt | null;
}

export type QuantyChatAction<T extends QuantyChatTurnLike> =
  | { type: 'set-input'; value: string }
  | { type: 'new-chat' }
  | { type: 'copied'; key: string | null }
  | { type: 'toggle-sources'; turnId: string }
  | { type: 'local-error'; message: string }
  | { type: 'request-start'; retry: boolean; userTurn?: T; prompt: QuantyLastPrompt }
  | { type: 'request-success'; assistantTurn: T }
  | { type: 'request-failure'; message: string }
  | { type: 'request-stopped' }
  | { type: 'request-settled' };

export function createQuantyChatState<T extends QuantyChatTurnLike = QuantyChatTurnLike>(): QuantyChatState<T> {
  return {
    turns: [],
    input: '',
    sending: false,
    error: null,
    errorRetryable: false,
    stopped: false,
    copiedKey: null,
    expandedSources: {},
    lastPrompt: null,
  };
}

export function quantyChatReducer<T extends QuantyChatTurnLike>(
  state: QuantyChatState<T>,
  action: QuantyChatAction<T>,
): QuantyChatState<T> {
  switch (action.type) {
    case 'set-input':
      return { ...state, input: action.value };
    case 'new-chat':
      return createQuantyChatState<T>();
    case 'copied':
      return { ...state, copiedKey: action.key };
    case 'toggle-sources': {
      const next = { ...state.expandedSources };
      if (next[action.turnId]) delete next[action.turnId];
      else next[action.turnId] = true;
      return { ...state, expandedSources: next };
    }
    case 'local-error':
      // Notices that are not chat failures (e.g. clipboard) must not touch an in-flight request.
      return { ...state, error: action.message, errorRetryable: false };
    case 'request-start':
      return {
        ...state,
        // Retry reuses the last user turn already in history; never append a duplicate.
        turns: action.retry || !action.userTurn ? state.turns : [...state.turns, action.userTurn],
        // Clear the composer only when the sent text is what the user typed. Tapping a chip
        // must not wipe a half-written message.
        input: !action.retry && state.input.trim() === action.prompt.text ? '' : state.input,
        error: null,
        errorRetryable: false,
        stopped: false,
        sending: true,
        lastPrompt: action.prompt,
      };
    case 'request-success':
      return {
        ...state,
        turns: [...state.turns, action.assistantTurn],
        sending: false,
        error: null,
        errorRetryable: false,
        stopped: false,
      };
    case 'request-failure':
      return { ...state, sending: false, error: action.message, errorRetryable: true, stopped: false };
    case 'request-stopped':
      return { ...state, sending: false, error: null, errorRetryable: false, stopped: true };
    case 'request-settled':
      return state.sending ? { ...state, sending: false } : state;
    default:
      return state;
  }
}

/**
 * Messages sent to /v1/ai/chat: only real user/assistant turns, never failed placeholder
 * turns, capped to the last 20 by quantyRequest. The last entry is the user's latest prompt.
 */
export function quantyChatHistory<T extends QuantyChatTurnLike>(turns: readonly T[]): QuantyChatMessage[] {
  return turns
    .filter((turn) => !turn.failed && (turn.role === 'user' || turn.role === 'assistant'))
    .map(({ role, content }) => ({ role, content }));
}

/** Retry is offered only for a failed chat request whose prompt and user turn are still in history. */
export function canRetryQuantyChat<T extends QuantyChatTurnLike>(state: QuantyChatState<T>): boolean {
  if (state.sending || !state.lastPrompt || !(state.stopped || (state.error && state.errorRetryable))) return false;
  const last = state.turns[state.turns.length - 1];
  return Boolean(last && last.role === 'user' && !last.failed && last.content.trim() === state.lastPrompt.text.trim());
}

export interface QuantySheetInsets { top: number; bottom: number; left: number; right: number }

export type QuantyPlatform = 'ios' | 'android' | 'windows' | 'macos' | 'web';

export interface QuantySheetPadding {
  headerTop: number;
  side: { left: number; right: number };
  composerBottom: number;
}

/**
 * Padding for the Quanty sheet from real safe-area insets. The composer drops the bottom inset
 * while the keyboard is open (the keyboard already covers the home indicator).
 */
export function quantySheetPadding(
  insets: QuantySheetInsets,
  platform: QuantyPlatform,
  keyboardVisible: boolean,
  base: { sm: number; base: number },
): QuantySheetPadding {
  const clean = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0);
  return {
    // iOS pageSheet already starts below the status bar; Android Modal content does not.
    headerTop: (platform === 'android' ? clean(insets.top) : 0) + base.sm,
    side: { left: Math.max(base.base, clean(insets.left)), right: Math.max(base.base, clean(insets.right)) },
    composerBottom: keyboardVisible ? base.sm : Math.max(clean(insets.bottom), base.sm),
  };
}

/** Source toggle state exposed to accessibilityState={{ expanded }}. */
export function isSourcesExpanded<T extends QuantyChatTurnLike>(state: QuantyChatState<T>, turnId: string): boolean {
  return Boolean(state.expandedSources[turnId]);
}

/** Copy key for per-turn copy actions (reply, OTP, draft). */
export function turnCopyKey(turnId: string, part: 'reply' | 'otp' | 'draft'): string {
  return `${part}-${turnId}`;
}

/**
 * Builds the next request payload state for a send or retry without mutating the previous turns.
 * Returns null when a retry cannot safely reuse the preceding user turn.
 */
export function prepareQuantySend<T extends QuantyChatTurnLike>(
  turns: readonly T[],
  rawText: string,
  options?: { intent?: QuantyIntent; retry?: boolean; id?: string; previousPrompt?: QuantyLastPrompt | null },
): { history: QuantyChatMessage[]; prompt: QuantyLastPrompt; turns: T[]; userTurn?: T } | null {
  const text = rawText.trim();
  if (!text) return null;
  if (options?.retry) {
    const last = turns[turns.length - 1];
    if (!last || last.role !== 'user' || last.failed || last.content.trim() !== text) return null;
    return {
      history: quantyChatHistory(turns),
      prompt: { text, intent: options.intent ?? options.previousPrompt?.intent },
      turns: [...turns],
    };
  }
  // The intent travels in `prompt`, never on the user turn: turn.intent selects action cards.
  const userTurn = { id: options?.id ?? `u-${turns.length + 1}`, role: 'user', content: text } as T;
  const nextTurns = [...turns, userTurn];
  return {
    history: quantyChatHistory(nextTurns),
    prompt: { text, intent: options?.intent },
    turns: nextTurns,
    userTurn,
  };
}

export type { QuantyChatMessage };
