'use client';

import type { ReactNode } from 'react';
import { Search, X } from 'lucide-react';

interface SearchPillProps {
  /** Visible hint when no query is applied, for example "Search inbox". */
  placeholder: string;
  /** Accessible name of the main button. It contains the visible text. */
  label: string;
  /** Applied query, shown in place of the placeholder. */
  query: string;
  /** True when the module draws a round action button at the bottom right, so the pill stops short of it. */
  hasFab: boolean;
  /** Whether the search sheet is open. */
  expanded?: boolean;
  onOpen: () => void;
  onClear: () => void;
  /** Right end of the pill, for example the Quanty button. The pill never opens it. */
  trailing?: ReactNode;
}

/** Fixed bottom search field for phones. Layout lives in search.css; it is hidden at 768px and wider. */
export default function SearchPill({ placeholder, label, query, hasFab, expanded = false, onOpen, onClear, trailing }: SearchPillProps) {
  const text = query.trim();
  return (
    <div className="qm-pill" data-fab={hasFab ? 'true' : 'false'} data-has-query={text ? 'true' : 'false'}>
      <button
        type="button"
        className="qm-pill-main"
        onClick={onOpen}
        aria-haspopup="dialog"
        aria-expanded={expanded}
        aria-label={label}
        title={label}
      >
        <Search size={18} aria-hidden />
        <span className="qm-pill-text">{text || placeholder}</span>
      </button>
      {text ? (
        <button type="button" className="qm-pill-clear" onClick={onClear} aria-label="Clear search" title="Clear search">
          <X size={16} aria-hidden />
        </button>
      ) : null}
      {trailing ? <span className="qm-pill-trailing">{trailing}</span> : null}
    </div>
  );
}
