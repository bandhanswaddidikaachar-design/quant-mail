/**
 * Phone mail list clearance for the floating Compose button (.qm-fab, shell.css phone block).
 * The FAB is position: fixed above the in-flow tab bar, so it floats over the bottom of the
 * list scroller. These numbers say how much room the list must leave so the last row and the
 * pagination controls are never under it. Values come from shell.css; tests read that file.
 */
export interface FabGeometry {
  /** FAB box height in px. */
  height: number;
  /** Gap between the tab bar top and the FAB bottom, in px. */
  offset: number;
  /** Distance from the viewport's right edge, in px. */
  right: number;
  /** Widest the FAB can get: horizontal padding + icon + gap + label max-width, in px. */
  maxWidth: number;
}

/** Extra breathing room between list content and the FAB, in px. */
export const FAB_CLEAR_MARGIN = 12;

/** Bottom padding the list scroller needs so its last row ends above the FAB. */
export function listEndClearance(fab: FabGeometry, margin = FAB_CLEAR_MARGIN): number {
  return fab.offset + fab.height + margin;
}

/**
 * Right padding the pagination footer needs so its controls stay left of the FAB. The footer
 * sits directly above the tab bar, which is lower than the FAB's top edge, so horizontal
 * clearance is enough.
 */
export function footRightClearance(fab: FabGeometry, margin = 8): number {
  return fab.right + fab.maxWidth + margin;
}

/** True when footer content of `contentWidth` px fits left of the FAB at `viewportWidth`. */
export function footFits(viewportWidth: number, contentWidth: number, leftPadding: number, fab: FabGeometry): boolean {
  return leftPadding + contentWidth <= viewportWidth - footRightClearance(fab);
}
