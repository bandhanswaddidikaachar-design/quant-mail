/** The list header (cross-app results and notices) also occupies part of the viewport. */
export function inboxEmptyLayout(viewportHeight: number, headerHeight: number, bottomClearance: number) {
  const available = Math.max(0, viewportHeight - headerHeight - bottomClearance);
  // Below this, keep room for the title, explanation and action, not the decorative icon.
  return { available, compact: available < 260 };
}

/** Invert the opaque header pair, as the Focused/Other control does in every theme. */
export function selectedFolderColors(headerBackground: string, headerText: string) {
  return { backgroundColor: headerText, color: headerBackground };
}
