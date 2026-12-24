/**
 * Undo Send duration options (pure, no React Native imports so vitest can load it).
 *
 * Must stay in step with the web SettingsModal picker and the server's accepted range:
 * 0 = Off (mobile), and POST /v1/mail/send accepts 1..60 seconds. A valid stored value
 * outside the base list (for example 37) is kept as an option so the account can
 * see and retain its current choice instead of silently dropping it.
 */

export const UNDO_SEND_BASE_OPTIONS = [0, 5, 10, 20, 30, 45, 60] as const;
export const UNDO_SEND_DEFAULT_SECONDS = 5;
export const UNDO_SEND_MIN_SECONDS = 0;
export const UNDO_SEND_MAX_SECONDS = 60;

export function isValidUndoSendSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= UNDO_SEND_MIN_SECONDS &&
    value <= UNDO_SEND_MAX_SECONDS
  );
}

/** The value the modal treats as current. Invalid/missing prefs fall back to the 5s default. */
export function normalizeUndoSendSeconds(value: unknown): number {
  return isValidUndoSendSeconds(value) ? value : UNDO_SEND_DEFAULT_SECONDS;
}

/** Ordered, de-duplicated options: base durations plus a valid custom current value. */
export function undoSendOptions(current: unknown): number[] {
  const active = normalizeUndoSendSeconds(current);
  const options: number[] = [...UNDO_SEND_BASE_OPTIONS];
  if (!options.includes(active)) {
    options.push(active);
    options.sort((a, b) => a - b);
  }
  return options;
}

export function undoSendOptionLabel(seconds: number): string {
  return seconds === 0 ? 'Off' : `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

/**
 * Value to persist for a tapped option, or null when the tap must not write:
 * the option is invalid, or it is already the current duration (tapping the
 * current option just closes the sheet; "Cancel"/outside/Back never call onSelect).
 * Note 0 ("Off") is a real value and is only null when Off is already current.
 */
export function selectionForUndoSend(current: unknown, option: number): number | null {
  if (!isValidUndoSendSeconds(option)) return null;
  return option === normalizeUndoSendSeconds(current) ? null : option;
}
