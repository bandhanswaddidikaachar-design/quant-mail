/**
 * Pure header and address-block rules for the native composer. No react-native imports so vitest
 * can load it.
 *
 * Patterns (Mobbin, iOS; Android uses the same references because Mobbin has no Android category):
 * - Apple Mail compose 23cc90b2: centered title that becomes the subject once typed, round close
 *   and a round Send that stays dimmed until the message can be sent, and one collapsed
 *   "Cc/Bcc, From:" row under To.
 * - Gmail compose 12d32abb: To row with an expand chevron that reveals Cc/Bcc and the From account.
 */

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward';

/** Header title: the typed subject wins, otherwise a label for what the user is writing. */
export function composeTitle(subject: string | null | undefined, mode: ComposeMode): string {
  const typed = typeof subject === 'string' ? subject.replace(/\s+/g, ' ').trim() : '';
  if (typed) return typed;
  if (mode === 'forward') return 'Forward';
  if (mode === 'reply' || mode === 'replyAll') return 'Reply';
  return 'New Message';
}

/** Same split rule as RecipientField: commas, semicolons and whitespace separate addresses. */
export function pendingAddresses(raw: string | null | undefined): string[] {
  return typeof raw === 'string' ? raw.split(/[,;\s]+/).filter((part) => part.length > 0) : [];
}

/**
 * Send is offered only when at least one To address (committed chip or text still in the field)
 * is valid. Mixed valid/invalid input stays sendable so send() can name the invalid addresses.
 */
export function hasSendableRecipient(
  to: readonly string[],
  toInput: string | null | undefined,
  isValid: (address: string) => boolean,
): boolean {
  return [...to, ...pendingAddresses(toInput)].some((address) => isValid(address));
}

/** Cc/Bcc start expanded whenever they already hold an address (reply-all, reopened drafts). */
export function ccBlockStartsOpen(cc: readonly string[] | null | undefined, bcc?: readonly string[] | null): boolean {
  return (cc?.length ?? 0) > 0 || (bcc?.length ?? 0) > 0;
}

/** Signature block put into an untouched body. Only an explicit `true` enables it (server default is off). */
export function signatureSeed(signature: string | null | undefined, enabled: boolean | null | undefined): string {
  const text = typeof signature === 'string' ? signature.trim() : '';
  return enabled === true && text ? `\n\n-- \n${text}\n` : '';
}

/**
 * Body to show once the reply/forward quote has loaded, or null to leave the body alone.
 * An empty body takes the quote; a body that is only the seeded signature keeps it above the quote;
 * anything the user typed is never replaced.
 */
export function bodyAfterQuote(current: string, seed: string, quoted: string): string | null {
  if (current.trim() === '') return quoted;
  if (seed && current === seed) return `${seed}${quoted}`;
  return null;
}

/**
 * Body after the signature preference loads. An empty body takes the seed; a body that is exactly
 * the reply quote gets the seed above it; anything else (typed text, mailto body) is kept.
 */
export function bodyWithSignature(current: string, seed: string, quote: string): string {
  if (!seed) return current;
  if (current.trim() === '') return seed;
  if (quote && current === quote) return `${seed}${current}`;
  return current;
}

/** Text of the collapsed row, e.g. "Cc/Bcc, From: me@example.com". */
export function collapsedAddressSummary(fromEmail: string | null | undefined): string {
  const from = typeof fromEmail === 'string' ? fromEmail.trim() : '';
  return from ? `Cc/Bcc, From: ${from}` : 'Cc/Bcc, From';
}
