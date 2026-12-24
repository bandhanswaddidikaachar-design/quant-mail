/**
 * QuantMail Mobile - pure phone-number to dialer URL helper (no React Native imports so it can be unit tested).
 *
 * Only ordinary formatted phone numbers are accepted. The result is always `tel:` followed by an optional
 * leading `+` and digits, so it can only open the system dialer with the number pre-filled. Pause/wait
 * characters, `*`/`#` service codes, extensions and free text are rejected instead of being passed on.
 */

const MAX_DIGITS = 15; // E.164 maximum
const MIN_DIGITS = 3; // shortest emergency/service numbers

// Digits, spaces (plain, no-break, thin), parentheses, dots and hyphen/dash variants, with an optional single
// leading "+". Line breaks and other control characters are deliberately excluded.
const FORMATTED_NUMBER = /^\+?[\d \u00a0\u2009().\u2010-\u2015-]+$/;

/** Returns `tel:+15551234567` style URL for an ordinary formatted number, or null when it is not dialable. */
export function dialerUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!FORMATTED_NUMBER.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) return null;
  return `tel:${trimmed.startsWith('+') ? '+' : ''}${digits}`;
}
