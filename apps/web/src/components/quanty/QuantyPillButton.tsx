'use client';

import { QuantyMark } from '../shell/icons';

/**
 * The Quanty entry at the right end of the phone search pill (Wave 66). The pill renders this in its
 * `trailing` slot; this button never owns any state. `onOpen` is the same callback that opens the drawer
 * everywhere else, and the drawer decides on its own whether to show as a bottom sheet.
 */
export default function QuantyPillButton({ onOpen, expanded = false }: { onOpen: () => void; expanded?: boolean }) {
  return (
    <button
      type="button"
      className="qm-quanty-pill-btn"
      onClick={onOpen}
      aria-label="Ask Quanty"
      title="Ask Quanty"
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-controls="qm-quanty-drawer"
    >
      <QuantyMark size={22} animated={false} />
    </button>
  );
}
