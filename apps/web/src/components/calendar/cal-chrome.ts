/**
 * Mobile chrome rules for the Calendar module, kept free of React so they can be tested.
 *
 * The shell hides the phone top bar and tab bar when a scroller reports a downward pan
 * (`lib/scroll-chrome`). That only suits a long list. Day and 3-day also scroll themselves to about
 * 08:00 on open, which the controller can read as a pan and hide the bars, and the user then has to
 * scroll back up to get them again. Month is a fixed-height grid. So those views keep the chrome
 * visible, and only Agenda (a real list) may retract it.
 */
import type { ViewKey } from './cal-utils';

/** Views whose scroller may retract the shell chrome. Everything else keeps it visible. */
export const CHROME_RETRACTING_VIEWS: ReadonlySet<ViewKey> = new Set<ViewKey>(['agenda']);

export interface CalendarChromeInput {
  isMobile: boolean;
  view: ViewKey;
  /** Search focus, an open menu, the editor or any other overlay. */
  overlayOpen: boolean;
}

/** True when the shell chrome must stay visible (the scroll hide is switched off). */
export function calendarChromeLocked({ isMobile, view, overlayOpen }: CalendarChromeInput): boolean {
  if (overlayOpen) return true;
  // Desktop has no retracting chrome; the shell rules only apply on phones.
  if (!isMobile) return true;
  return !CHROME_RETRACTING_VIEWS.has(view);
}
