/**
 * Mobile folder drawer contract (Wave 64, issue 5).
 *
 * The drawer is the `aside.nav` in MailApp. Below 1024px it becomes a modal sheet; below 768px it also
 * drops controls that already have a single primary place elsewhere. This file is the readable source of
 * truth for that table. `nav-drawer.test.ts` checks it against the real stylesheet text, so a control cannot
 * come back on a phone without a failing test.
 */

export type DrawerBand = 'phone' | 'tablet' | 'desktop';

export type DrawerControl =
  | 'account'
  | 'compose'
  | 'search'
  | 'refresh'
  | 'palette'
  | 'hide-sidebar'
  | 'folders'
  | 'labels'
  | 'create-label'
  | 'create-view'
  | 'apps'
  | 'settings';

/** The drawer is an off-canvas modal sheet at this width and below. Same query the stylesheets use. */
export const DRAWER_MODAL_QUERY = '(max-width: 1023px)';

/** `phone` < 768px, `tablet` 768-1023px, `desktop` >= 1024px (the same breakpoints the stylesheets use). */
export function drawerBand(viewportWidth: number): DrawerBand {
  if (viewportWidth < 768) return 'phone';
  if (viewportWidth < 1024) return 'tablet';
  return 'desktop';
}

/** The drawer is a modal sheet (dialog, focus trap, scrim) exactly when it is not part of the page grid. */
export function drawerIsModalBand(band: DrawerBand): boolean {
  return band !== 'desktop';
}

interface ControlRule {
  /** Bands where the control is rendered and reachable. */
  bands: readonly DrawerBand[];
  /** Where the action lives for a phone user when the drawer copy is hidden. */
  phonePrimary: string;
  /** Selector the stylesheet hides, when this file's stylesheet owns the rule. */
  selector?: string;
  /** Stylesheet that owns the phone hide. */
  owner?: 'nav-drawer.css' | 'compose.css' | 'globals.css';
}

const ALL: readonly DrawerBand[] = ['phone', 'tablet', 'desktop'];

export const DRAWER_CONTROLS: Readonly<Record<DrawerControl, ControlRule>> = {
  account: { bands: ALL, phonePrimary: 'Drawer header (identity) and top-bar account menu' },
  compose: {
    bands: ['tablet', 'desktop'],
    phonePrimary: 'Compose button (FAB) above the tab bar',
    selector: '.nav-compose',
    owner: 'compose.css',
  },
  // Hidden at 768px and up by shell.css (the top bar owns search there) and at 767px and below by
  // nav-drawer.css, so the drawer never shows a third search entry at any width.
  search: {
    bands: [],
    phonePrimary: 'Top-bar search icon (one search for every module)',
    selector: '.nav-search',
    owner: 'nav-drawer.css',
  },
  refresh: {
    bands: ['tablet', 'desktop'],
    phonePrimary: 'Pull to refresh in the message list',
    selector: '.nav-tool-refresh',
    owner: 'nav-drawer.css',
  },
  // Kept on phones: the drawer is its only touch entry (the launcher that also lists it is hidden below 768px).
  palette: {
    bands: ALL,
    phonePrimary: 'Drawer tool row (Sparkles button), the only touch entry to the command palette',
  },
  'hide-sidebar': {
    bands: ['desktop'],
    phonePrimary: 'Not applicable: the drawer closes with the scrim, Escape or by choosing a folder',
    selector: '.nav-tool-hide',
    owner: 'globals.css',
  },
  folders: { bands: ALL, phonePrimary: 'Drawer folder list (Inbox, Drafts, Sent and the rest)' },
  labels: { bands: ALL, phonePrimary: 'Drawer Labels section, with its expand toggles' },
  'create-label': { bands: ALL, phonePrimary: 'Drawer, the + beside Labels' },
  'create-view': { bands: ALL, phonePrimary: 'Drawer, the + beside Views' },
  apps: { bands: ['phone', 'tablet'], phonePrimary: 'Drawer (external Quantrinity apps, not the four suite modules)' },
  settings: { bands: ALL, phonePrimary: 'Drawer Settings item (the account menu also lists Settings)' },
};

export function drawerControlVisible(control: DrawerControl, band: DrawerBand): boolean {
  return DRAWER_CONTROLS[control].bands.includes(band);
}

export function visibleDrawerControls(band: DrawerBand): DrawerControl[] {
  return (Object.keys(DRAWER_CONTROLS) as DrawerControl[]).filter((control) => drawerControlVisible(control, band));
}
