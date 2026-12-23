'use client';

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { SuiteModule, SuiteTarget } from '@/lib/app-shell';
import {
  SEARCH_GROUP_LIMIT,
  SEARCH_MIN_CHARS,
  addSearchHistory,
  clearSearchHistory,
  personEmail,
  readSearchHistory,
  removeSearchHistory,
  suiteSearch,
  type SearchScope,
  type SuiteSearchResult,
} from '@/lib/api-search';
import {
  SEARCH_SCOPE_CHIPS,
  formatResultTime,
  resultSummary,
  scopeLabel,
  scopeLimit,
  splitHighlight,
} from '@/lib/search-highlight';
import { searchEscapeAction } from '@/lib/search-entry';
import { ApiError } from '@/lib/api';

interface SuiteSearchProps {
  module: SuiteModule;
  value: string;
  onChange: (value: string) => void;
  /** Plain submit: runs the mail search (current behaviour). */
  onSubmit: (value: string) => void;
  /** A result was chosen. */
  onPick: (target: SuiteTarget) => void;
  saveHistory: boolean;
  includeDeleted: boolean;
  /** Focus the search input on mount (used by the mobile search sheet). */
  autoFocus?: boolean;
  /** Called on Escape when the dropdown is closed and the query is empty (lets the mobile sheet dismiss). */
  onEscape?: () => void;
  /** Input element id (defaults to the desktop topbar input). */
  inputId?: string;
  /** Footer line under the results; says what Enter does. Defaults to the mail search wording. */
  enterHint?: (query: string) => string;
}

type GroupKey = 'mail' | 'events' | 'people' | 'files' | 'recent';

interface Item {
  id: string;
  group: GroupKey;
  title: string;
  detail?: string;
  /** Short time shown at the end of the title line (mail only). */
  when?: string;
  target?: SuiteTarget;
  recent?: string;
}

const GROUP_LABEL: Record<GroupKey, string> = {
  mail: 'Mail',
  events: 'Events',
  people: 'People',
  files: 'Files',
  recent: 'Recent searches',
};

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function toItems(result: SuiteSearchResult, limit: number): Item[] {
  const items: Item[] = [];
  for (const thread of result.mail.slice(0, limit)) {
    items.push({
      id: `mail:${thread.threadId}`,
      group: 'mail',
      title: thread.subject || '(no subject)',
      detail: [thread.primarySender, thread.snippet].filter(Boolean).join(' \u2014 '),
      when: formatResultTime(thread.lastMessageAt),
      target: { kind: 'mail', threadId: thread.threadId },
    });
  }
  for (const event of result.events.slice(0, limit)) {
    items.push({
      id: `event:${event.id}`,
      group: 'events',
      title: event.title || '(no title)',
      detail: [formatWhen(event.start), event.location].filter(Boolean).join(' · '),
      target: { kind: 'event', id: event.id, calendarId: event.calendarId, start: event.start, title: event.title },
    });
  }
  for (const person of result.people.slice(0, limit)) {
    items.push({
      id: `person:${person.id}`,
      group: 'people',
      title: person.displayName || personEmail(person) || '(no name)',
      detail: personEmail(person),
      target: { kind: 'person', id: person.id, name: person.displayName },
    });
  }
  for (const file of result.files.slice(0, limit)) {
    items.push({
      id: `file:${file.id}`,
      group: 'files',
      title: file.name,
      detail: formatSize(file.size),
      target: { kind: 'file', id: file.id, name: file.name },
    });
  }
  return items;
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden focusable="false">
      <circle cx="7" cy="7" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/** Text with the query terms wrapped in <mark>. Everything is a React text node, never HTML. */
function Marked({ text, query }: { text: string; query: string }) {
  const parts = splitHighlight(text, query);
  return (
    <>
      {parts.map((part, index) =>
        part.match ? (
          <mark key={index} className="qm-search-mark">
            {part.text}
          </mark>
        ) : (
          <Fragment key={index}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}

export default function SuiteSearch({
  module,
  value,
  onChange,
  onSubmit,
  onPick,
  saveHistory,
  includeDeleted,
  autoFocus = false,
  onEscape,
  inputId = 'qm-top-search',
  enterHint,
}: SuiteSearchProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [scope, setScope] = useState<SearchScope>('all');
  const [result, setResult] = useState<SuiteSearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const wrapRef = useRef<HTMLFormElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const seq = useRef(0);
  const listId = useId();

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  const query = value.trim();
  const searching = query.length >= SEARCH_MIN_CHARS;
  const limit = scopeLimit(scope, SEARCH_GROUP_LIMIT);

  // Debounced fetch (250 ms, minimum 2 characters).
  useEffect(() => {
    if (!searching) {
      seq.current += 1;
      setResult(null);
      setActive(-1);
      setLoading(false);
      setError(null);
      return;
    }
    const id = ++seq.current;
    setResult(null);
    setActive(-1);
    setLoading(true);
    const timer = window.setTimeout(() => {
      suiteSearch(query, { scope, limit, includeDeleted })
        .then((data) => {
          if (id !== seq.current) return;
          setResult(data);
          setError(null);
          setLoading(false);
        })
        .catch((cause: unknown) => {
          if (id !== seq.current) return;
          setResult(null);
          setLoading(false);
          if (cause instanceof ApiError && (cause.status === 404 || cause.status === 501)) {
            setError('Search across QuantMail isn’t available yet. Press Enter to search mail.');
          } else if (cause instanceof ApiError && cause.status === 0) {
            setError('Can’t reach QuantMail.');
          } else {
            setError('Search failed. Press Enter to search mail.');
          }
        });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [includeDeleted, limit, query, scope, searching]);

  const showRecent = saveHistory && !searching && query === '' && history.length > 0;

  const items = useMemo<Item[]>(() => {
    if (searching) return result ? toItems(result, limit) : [];
    if (showRecent) {
      return history.map((text) => ({ id: `recent:${text}`, group: 'recent' as const, title: text, recent: text }));
    }
    return [];
  }, [history, limit, result, searching, showRecent]);

  useEffect(() => {
    setActive(-1);
  }, [items]);

  // Close when clicking elsewhere.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onPointer);
    return () => window.removeEventListener('mousedown', onPointer);
  }, [open]);

  const remember = useCallback(
    (text: string) => {
      if (saveHistory) setHistory(addSearchHistory(text));
    },
    [saveHistory],
  );

  const forget = useCallback((text: string) => {
    setHistory(removeSearchHistory(text));
  }, []);

  const choose = useCallback(
    (item: Item) => {
      if (item.recent !== undefined) {
        onChange(item.recent);
        inputRef.current?.focus();
        return;
      }
      if (!item.target) return;
      remember(query);
      setOpen(false);
      inputRef.current?.blur();
      onPick(item.target);
    },
    [onChange, onPick, query, remember],
  );

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const picked = active >= 0 ? items[active] : undefined;
    if (picked) {
      choose(picked);
      return;
    }
    if (query) remember(query);
    setOpen(false);
    onSubmit(query);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const visible = open && items.length > 0;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) setOpen(true);
      else if (visible) setActive((index) => (index + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      if (!visible) return;
      event.preventDefault();
      setActive((index) => (index <= 0 ? items.length - 1 : index - 1));
    } else if (event.key === 'Delete') {
      // Remove the highlighted recent search, like the address-bar suggestions.
      const picked = visible && active >= 0 ? items[active] : undefined;
      if (picked?.recent === undefined) return;
      event.preventDefault();
      forget(picked.recent);
    } else if (event.key === 'Escape') {
      const action = searchEscapeAction(open, Boolean(onEscape));
      if (action === 'close-list') {
        event.preventDefault();
        setOpen(false);
        setActive(-1);
        return;
      }
      event.currentTarget.blur();
      if (action === 'dismiss-sheet') {
        // The mobile sheet is the only search entry: dismissing it must not drop the typed query.
        onEscape?.();
        return;
      }
      onChange('');
      onSubmit('');
    }
  };

  const grouped = useMemo(() => {
    const order: GroupKey[] = ['recent', 'mail', 'events', 'people', 'files'];
    return order
      .map((group) => ({ group, entries: items.map((item, index) => ({ item, index })).filter((e) => e.item.group === group) }))
      .filter((g) => g.entries.length > 0);
  }, [items]);

  const placeholder = 'Search mail, events, people and files';
  const panelOpen = open && (searching || showRecent);
  const activeId = active >= 0 && items[active] ? `${listId}-${active}` : undefined;
  const done = searching && !loading && !error && result !== null;

  return (
    <form
      className="qm-topbar-search"
      role="search"
      onSubmit={submit}
      ref={wrapRef}
      data-module={module}
      onBlur={(event) => {
        // Tabbing out of the search (input, scope chips, Clear) closes the dropdown.
        const next = event.relatedTarget as Node | null;
        if (next && wrapRef.current && !wrapRef.current.contains(next)) setOpen(false);
      }}
    >
      <span className="qm-topbar-search-icon">
        <SearchIcon />
      </span>
      <input
        id={inputId}
        ref={inputRef}
        type="search"
        role="combobox"
        aria-expanded={panelOpen}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        autoComplete="off"
        spellCheck={false}
        autoFocus={autoFocus}
        onFocus={() => {
          if (saveHistory) setHistory(readSearchHistory());
          setOpen(true);
        }}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
      />
      {panelOpen ? (
        <div
          className="qm-search-panel"
          onMouseDown={(event) => {
            // Keep focus in the input when clicking results, but let the scope chips take focus.
            if (!(event.target as Element).closest('.qm-search-scope-chip')) event.preventDefault();
          }}
          onKeyDown={(event) => {
            // Focus is on a scope chip or Clear: Escape closes the list and returns to the input.
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              inputRef.current?.focus();
            }
          }}
        >
          <div className="qm-search-scope" role="group" aria-label="Search in">
            {SEARCH_SCOPE_CHIPS.map((chip) => (
              <button
                key={chip.scope}
                type="button"
                className={`qm-search-scope-chip${scope === chip.scope ? ' on' : ''}`}
                aria-pressed={scope === chip.scope}
                onClick={() => setScope(chip.scope)}
              >
                {chip.label}
              </button>
            ))}
          </div>
          {showRecent ? (
            <div className="qm-search-head">
              <span>Recent searches</span>
              <button
                type="button"
                className="qm-search-clear"
                onClick={() => {
                  clearSearchHistory();
                  setHistory([]);
                }}
              >
                Clear
              </button>
            </div>
          ) : null}
          <div id={listId} role="listbox" aria-label="Search results" className="qm-search-list">
            {grouped.map(({ group, entries }) => (
              <div key={group} role="presentation" className="qm-search-group">
                {group !== 'recent' ? (
                  <div className="qm-search-group-title" role="presentation">
                    {GROUP_LABEL[group]}
                  </div>
                ) : null}
                {entries.map(({ item, index }) => (
                  <div
                    key={item.id}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={index === active}
                    className={`qm-search-item${index === active ? ' active' : ''}`}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => choose(item)}
                  >
                    <span className="qm-search-line">
                      <span className="qm-search-title">
                        {item.recent === undefined ? <Marked text={item.title} query={query} /> : item.title}
                      </span>
                      {item.when ? <span className="qm-search-when">{item.when}</span> : null}
                      {item.recent !== undefined ? (
                        <button
                          type="button"
                          className="qm-search-forget"
                          tabIndex={-1}
                          aria-hidden
                          title="Remove from recent searches (Delete)"
                          onClick={(event) => {
                            event.stopPropagation();
                            forget(item.recent as string);
                          }}
                        >
                          ×
                        </button>
                      ) : null}
                    </span>
                    {item.detail ? (
                      <span className="qm-search-detail">
                        <Marked text={item.detail} query={query} />
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            ))}
          </div>
          {searching && loading && items.length === 0 ? (
            <div className="qm-search-status" role="status">
              Searching…
            </div>
          ) : null}
          {done && items.length === 0 ? (
            <div className="qm-search-status" role="status">
              No results{scope === 'all' ? '' : ` in ${scopeLabel(scope)}`} for “{query}”.
              {scope !== 'all' ? (
                <>
                  {' '}
                  <button type="button" className="qm-search-clear" onClick={() => setScope('all')}>
                    Search everywhere
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
          {done && items.length > 0 ? (
            <div className="sr-only" role="status">
              {resultSummary(items.length, scope, query)}
            </div>
          ) : null}
          {searching && error ? (
            <div className="qm-search-status" role="alert">
              {error}
            </div>
          ) : null}
          {searching ? (
            <div className="qm-search-foot">
              {enterHint ? enterHint(query) : `Press Enter to search all mail for “${query}”`}
            </div>
          ) : null}
          {showRecent ? <div className="qm-search-foot">Delete removes the highlighted recent search</div> : null}
        </div>
      ) : null}
    </form>
  );
}
