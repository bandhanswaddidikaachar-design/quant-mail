'use client';

import { useRef } from 'react';
import { ExternalLink, GitBranch, Clapperboard, MessageSquare, Plus, Settings as SettingsIcon, ShieldCheck, Sparkles, X } from 'lucide-react';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import { phoneAppRows, type PhoneAppRow } from '@/lib/phone-apps';

const ICONS: Record<string, typeof Sparkles> = {
  quanty: Sparkles,
  quantgit: GitBranch,
  quantzing: MessageSquare,
  quantcooks: Clapperboard,
  quantid: ShieldCheck,
};

interface AppsSheetProps {
  open: boolean;
  onClose: () => void;
  onOpenQuanty: () => void;
  onOpenSettings: () => void;
}

/** Phone bottom sheet behind the fifth tab. Dialog, focus trap, Escape and scrim close, 44px+ rows. */
export default function AppsSheet({ open, onClose, onOpenQuanty, onOpenSettings }: AppsSheetProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(panelRef, onClose, '.qm-apps-row:not([aria-disabled])', open);
  if (!open) return null;

  const rows = phoneAppRows();
  const act = (row: PhoneAppRow) => {
    onClose();
    if (row.kind === 'quanty') onOpenQuanty();
    else if (row.kind === 'settings') onOpenSettings();
  };

  return (
    <div className="qm-apps-scrim" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={panelRef} className="qm-apps-sheet" role="dialog" aria-modal="true" aria-label="Apps" tabIndex={-1}>
        <div className="qm-apps-head">
          <h2>Apps</h2>
          <button type="button" className="qm-apps-close" onClick={onClose} aria-label="Close apps">
            <X size={18} aria-hidden />
          </button>
        </div>
        <ul className="qm-apps-list">
          {rows.map((row) => {
            const Icon = row.kind === 'settings' ? SettingsIcon : row.kind === 'placeholder' ? Plus : (ICONS[row.id] ?? Sparkles);
            const body = (
              <>
                <span className="qm-apps-icon"><Icon size={20} aria-hidden /></span>
                <span className="qm-apps-label">{row.label}</span>
                {row.kind === 'placeholder' ? <span className="qm-apps-hint">{row.hint}</span> : null}
                {row.kind === 'external' ? <ExternalLink size={14} aria-hidden className="qm-apps-ext" /> : null}
              </>
            );
            return (
              <li key={row.id}>
                {row.kind === 'external' ? (
                  <a className="qm-apps-row" href={row.href} target="_blank" rel="noopener noreferrer" onClick={onClose}>
                    {body}
                    <span className="qm-sr-only"> (opens in a new tab)</span>
                  </a>
                ) : row.kind === 'placeholder' ? (
                  <div className="qm-apps-row" aria-disabled="true">{body}</div>
                ) : (
                  <button type="button" className="qm-apps-row" onClick={() => act(row)}>{body}</button>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
