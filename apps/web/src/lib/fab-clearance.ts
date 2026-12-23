/**
 * Phone mail list end clearance for the fixed row above the tab bar: web-4's search pill and the
 * icon-only Compose FAB (.qm-fab, shell.css phone block). Both are 52px tall and sit 16px above the
 * in-flow tab bar, so they float over the bottom of the list scroller. Since Wave 66 the pager is the
 * last item inside the scroller, so only vertical room matters. Values come from shell.css; tests
 * read that file.
 *
 * Coordinator #501: the padding is constant. It is end-of-list clearance (room after the last row
 * and pager), not a fixed band over the viewport: while scrolling, rows pass behind the fixed row
 * like any overlay, and the padding only shows once the scroller reaches its end.
 */
export interface FabGeometry {
  /** Height of the fixed row (FAB and pill) in px. */
  height: number;
  /** Gap between the tab bar top and the row's bottom edge, in px. */
  offset: number;
}

/** Extra breathing room between list content and the fixed row, in px. */
export const FAB_CLEAR_MARGIN = 12;

/** Bottom padding the list scroller needs so its last item ends above the fixed row. */
export function listEndClearance(fab: FabGeometry, margin = FAB_CLEAR_MARGIN): number {
  return fab.offset + fab.height + margin;
}

/**
 * At rest at the end of the list, the last item's bottom edge sits this many px above the fixed
 * row's top edge. Positive means clear.
 */
export function restGapAboveRow(fab: FabGeometry, padding: number): number {
  return padding - (fab.offset + fab.height);
}
