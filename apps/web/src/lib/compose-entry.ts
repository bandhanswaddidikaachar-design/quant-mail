/**
 * Where the generic "new message" compose control appears, per viewport and module.
 * Pure data and logic, so vitest (node) can check it without a DOM.
 *
 * A generic entry opens a blank composer. Contextual actions that prefill it (reply, forward,
 * Email attendees, Email contact, Share file) are not generic entries and are not listed here.
 */

export type Viewport = 'mobile' | 'desktop';

export type ComposeScreen = 'mail' | 'calendar' | 'people' | 'files' | 'settings';

export type ComposeEntryId = 'fab' | 'drawer' | 'empty-state' | 'ribbon';

export interface ComposeEntry {
  id: ComposeEntryId;
  /** Selector of the control in the rendered DOM. */
  selector: string;
  /** Modules that render this control at all. */
  modules: readonly ComposeScreen[];
  /** Viewports where CSS shows it. */
  visibleOn: readonly Viewport[];
}

/** Mobile is the shell's tab-bar breakpoint: max-width 767px (shell.css). */
export const MOBILE_MAX_WIDTH_PX = 767;

export const COMPOSE_ENTRIES: readonly ComposeEntry[] = [
  // The floating Compose button: mail list only (MailApp renders it when view is mail and no reader is open).
  { id: 'fab', selector: '.qm-fab', modules: ['mail'], visibleOn: ['mobile'] },
  // Compose button next to the account switcher in the folder drawer.
  { id: 'drawer', selector: '.nav-compose', modules: ['mail'], visibleOn: ['desktop'] },
  // "New mail" in an empty inbox, quiet, label or archive list.
  { id: 'empty-state', selector: '.empty-compose', modules: ['mail'], visibleOn: ['desktop'] },
  // Ribbon "New mail" button (hidden at 767px and below by shell.css).
  { id: 'ribbon', selector: '.qm-ribbon', modules: ['mail'], visibleOn: ['desktop'] },
];

export function viewportFor(widthPx: number): Viewport {
  return widthPx <= MOBILE_MAX_WIDTH_PX ? 'mobile' : 'desktop';
}

/** Generic compose controls visible in one module at one viewport width. */
export function visibleComposeEntries(module: ComposeScreen, widthPx: number): ComposeEntryId[] {
  const viewport = viewportFor(widthPx);
  return COMPOSE_ENTRIES.filter((entry) => entry.modules.includes(module) && entry.visibleOn.includes(viewport)).map(
    (entry) => entry.id,
  );
}
