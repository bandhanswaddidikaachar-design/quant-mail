/**
 * Inbox list chrome policy. The header, folder chips, search pill and tab bar stay put while the
 * Inbox list scrolls (user report: they slid away, left a blank band at the top, and the list ended
 * with extra blank space). Mirrors the web decision in #1143/#1144: the Inbox list never retracts
 * chrome. Other tabs keep their own hide-on-scroll through useTabScrollChrome.
 */
export const INBOX_CHROME_RETRACTS = false;

/** `locked` argument for useTabScrollChrome: true keeps chrome visible whatever the scroll does. */
export function inboxChromeLockedVisible(overlayLocked: boolean): boolean {
  return overlayLocked || !INBOX_CHROME_RETRACTS;
}

/** Width the header caption can use: the screen minus avatar, sync button, gaps and padding. */
const CAPTION_RESERVED_WIDTH = 130;
/** Average glyph width of the 12pt caption, with margin for wide letters. */
const CAPTION_CHAR_WIDTH = 6.6;

/**
 * Header caption lines under the folder title. "email · Updated just now" shares one line when it
 * fits; otherwise the status moves to its own line instead of being cut to "Updated just…".
 */
export function headerCaptionLines(windowWidth: number, email: string, status: string | null | undefined): string[] {
  if (!status) return [email];
  const joined = `${email} \u00b7 ${status}`;
  const room = Math.max(0, windowWidth - CAPTION_RESERVED_WIDTH);
  return joined.length * CAPTION_CHAR_WIDTH <= room ? [joined] : [email, status];
}

export interface ScrimBand {
  /** Share of the scrim height, 0..1. */
  heightShare: number;
  /** Opacity of the solid screen-background fill. */
  opacity: number;
}

/**
 * Fade behind the floating Search pill and Compose button so list rows do not show through the gap
 * between them. Stacked solid bands, lightest at the top, so it needs no gradient package.
 */
export const BOTTOM_SCRIM_BANDS: readonly ScrimBand[] = [
  { heightShare: 0.34, opacity: 0.35 },
  { heightShare: 0.33, opacity: 0.7 },
  { heightShare: 0.33, opacity: 0.94 },
];
