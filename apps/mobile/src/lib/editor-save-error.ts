/**
 * QuantMail Mobile - pure helper deciding whether a recorded editor save error should be shown (no React Native imports).
 *
 * A save error is tied to the form snapshot it was produced for. Editing the form makes the error stale immediately,
 * and starting another save hides it while in flight; if the edit is reverted the old error does not come back.
 */

export interface LiveSaveErrorInput {
  error: string | null;
  /** Form snapshot at the time the error was recorded. */
  errorSnapshot: string | null;
  /** Current form snapshot. */
  currentSnapshot: string;
  saving: boolean;
}

export function liveSaveError(input: LiveSaveErrorInput): string | null {
  if (!input.error || input.saving) return null;
  if (input.errorSnapshot === null || input.errorSnapshot !== input.currentSnapshot) return null;
  return input.error;
}
