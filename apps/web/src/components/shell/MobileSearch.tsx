'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { SuiteModule, SuiteTarget } from '@/lib/app-shell';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import {
  MODULE_SEARCH_NOUN,
  applyDelayMs,
  createApplyScheduler,
  moduleHasFab,
  pillLabel,
  pillPlaceholder,
  pillVisible,
  sheetEnterHint,
} from '@/lib/search-pill';
import SearchPill from './SearchPill';
import SuiteSearch from './SuiteSearch';

interface MobileSearchProps {
  module: SuiteModule;
  /** Mail header title ("Inbox", "Unread", a label); used for the placeholder in mail. */
  mailTitle: string;
  /** Query that is applied to the module's list right now. */
  appliedQuery: string;
  /** Applies typed text to the module's list. Called with '' to clear. */
  onApply: (value: string) => void;
  onPick: (target: SuiteTarget) => void;
  saveHistory: boolean;
  includeDeleted: boolean;
  /** Mail reader open: the pill steps aside like the Compose button. */
  mailReaderOpen?: boolean;
  /** Right end of the pill, for example the Quanty button. */
  trailing?: ReactNode;
}

/**
 * The single phone search entry for every module: a bottom pill that opens one grouped search sheet.
 * Typing in the sheet filters the module's list as well. `/` and the `qm:open-mobile-search` event open the
 * same sheet. Escape or Cancel closes it and keeps the text.
 */
export default function MobileSearch({
  module,
  mailTitle,
  appliedQuery,
  onApply,
  onPick,
  saveHistory,
  includeDeleted,
  mailReaderOpen = false,
  trailing,
}: MobileSearchProps) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(appliedQuery);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const applyRef = useRef(onApply);
  applyRef.current = onApply;
  const moduleRef = useRef(module);
  moduleRef.current = module;
  const scheduler = useRef<ReturnType<typeof createApplyScheduler> | null>(null);
  if (!scheduler.current) {
    scheduler.current = createApplyScheduler(
      () => applyDelayMs(moduleRef.current),
      (value) => applyRef.current(value),
    );
  }

  const close = useCallback(() => {
    scheduler.current?.flush();
    setOpen(false);
  }, []);
  useDialogFocus(panelRef, close, 'input', open);

  const openSheet = useCallback(() => {
    setDraft(appliedQuery);
    setOpen(true);
  }, [appliedQuery]);

  useEffect(() => {
    const onOpen = () => openSheet();
    window.addEventListener('qm:open-mobile-search', onOpen);
    return () => window.removeEventListener('qm:open-mobile-search', onOpen);
  }, [openSheet]);

  // A module switch starts a fresh search: nothing queued for the old module may run, and the sheet closes.
  useEffect(() => {
    scheduler.current?.cancel();
    setOpen(false);
  }, [module]);

  // The sheet is a phone control. If the window grows past the phone breakpoint it is hidden by CSS,
  // so close it rather than leave an invisible focus trap.
  useEffect(() => {
    if (!open) return;
    const query = window.matchMedia('(min-width: 768px)');
    const onChange = () => {
      if (query.matches) close();
    };
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [open, close]);

  // Never leave a timer behind when the shell unmounts.
  useEffect(() => () => scheduler.current?.cancel(), []);

  return (
    <>
      {pillVisible(module, mailReaderOpen) ? (
        <SearchPill
          placeholder={pillPlaceholder(module, mailTitle)}
          label={pillLabel(module, mailTitle, appliedQuery)}
          query={appliedQuery}
          hasFab={moduleHasFab(module)}
          expanded={open}
          onOpen={openSheet}
          onClear={() => {
            scheduler.current?.cancel();
            setDraft('');
            onApply('');
          }}
          trailing={trailing}
        />
      ) : null}
      {open ? (
        <div
          className="qm-mobile-search-overlay qm-msearch"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            ref={panelRef}
            className="qm-mobile-search-sheet qm-msearch-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={`Search ${MODULE_SEARCH_NOUN[module] === 'mail' ? 'QuantMail' : MODULE_SEARCH_NOUN[module]}`}
            tabIndex={-1}
          >
            <div className="qm-msearch-head">
              <h2 className="qm-msearch-title">Search</h2>
              <button type="button" className="qm-msearch-cancel" onClick={close}>
                Cancel
              </button>
            </div>
            <SuiteSearch
              autoFocus
              module={module}
              value={draft}
              onChange={(value) => {
                setDraft(value);
                scheduler.current?.schedule(value);
              }}
              onSubmit={close}
              onPick={(target) => {
                scheduler.current?.flush();
                setOpen(false);
                onPick(target);
              }}
              onEscape={close}
              inputId="qm-mobile-search"
              saveHistory={saveHistory}
              includeDeleted={includeDeleted}
              enterHint={(query) => sheetEnterHint(module, query)}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}
