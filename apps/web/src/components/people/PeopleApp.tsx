'use client';

/**
 * People module (Outlook-style contacts). Owned by the web people/files workstream.
 * Root class: .qm-people (styles/people.css).
 */
import {
  Download,
  Plus,
  RefreshCw,
  Search,
  Star,
  Upload,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SuiteAppProps } from '@/lib/app-shell';
import { createScrollChromeState, stepScrollChrome } from '@/lib/scroll-chrome';
import {
  createContact,
  deleteContact,
  downloadContactsVcf,
  getContact,
  importVcf,
  listCategories,
  listContacts,
  listSuggestions,
  peopleErrorMessage,
  primaryEmail,
  updateContact,
  type Contact,
  type ContactSort,
  type ContactSuggestion,
  type PeopleCategory,
} from '@/lib/api-people';
import ContactAvatar, { clearPhotoCache } from './ContactAvatar';
import ContactDetail, { categoryClass } from './ContactDetail';
import ContactEditor from './ContactEditor';
import Dialog from './Dialog';
import OverflowMenu from './OverflowMenu';
import {
  contactSubtitle, groupContacts, indexLetters, listBody, peopleChromeLocked, pillQueryAction, rebaseOnChromeEpoch, suggestionRowLimit, suggestionsPlacement,
} from './people-layout';
import { usePhone } from './use-phone';

const PAGE_SIZE = 50;
const MAX_VCF_BYTES = 5 * 1024 * 1024;

type Filter = { kind: 'all' } | { kind: 'favorites' } | { kind: 'category'; name: string };

const SORT_LABELS: Record<ContactSort, string> = {
  first: 'First name',
  last: 'Last name',
  company: 'Company',
};

type EditorState = { contact: Contact | null; seed?: { displayName?: string; email?: string } } | null;

export default function PeopleApp(props: SuiteAppProps) {
  const { onCompose, onNavigate, onNotify, onChromeHiddenChange, refreshToken, phoneLead, searchQuery, chromeEpoch } = props;
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const scrollChromeRef = useRef(createScrollChromeState());
  const [debounced, setDebounced] = useState('');
  const [filter, setFilter] = useState<Filter>({ kind: 'all' });
  const [sort, setSort] = useState<ContactSort>('first');
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [categories, setCategories] = useState<PeopleCategory[]>([]);
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [selected, setSelected] = useState<Contact | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [editor, setEditor] = useState<EditorState>(null);
  const [confirmDelete, setConfirmDelete] = useState<Contact | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busyImport, setBusyImport] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  /** Bumps each time a contact is opened, so the detail view moves focus to its heading again. */
  const [detailOpens, setDetailOpens] = useState(0);
  const phone = usePhone();
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  // The list pane is display:none while a contact is open on a phone, which resets its scroll.
  const savedListScroll = useRef<number | null>(null);
  const returnFocusToRow = useRef(false);
  const requestRef = useRef(0);
  const importRef = useRef<HTMLInputElement | null>(null);
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;

  const notify = useCallback((message: string, kind?: 'info' | 'ok' | 'error') => {
    notifyRef.current?.(message, kind);
  }, []);

  // Open the contact picked in the suite search.
  const { target, onTargetHandled } = props;
  const targetPersonId = target?.kind === 'person' ? target.id : null;
  useEffect(() => {
    if (!targetPersonId) return;
    let live = true;
    getContact(targetPersonId)
      .then((contact) => {
        if (!live) return;
        setSelected(contact);
        setMobileDetail(true);
        setDetailOpens((value) => value + 1);
      })
      .catch((cause: unknown) => {
        if (live) notify(peopleErrorMessage(cause), 'error');
      })
      .finally(() => {
        if (live) onTargetHandled?.();
      });
    return () => {
      live = false;
    };
  }, [notify, onTargetHandled, targetPersonId]);

  // On phones the bottom search pill is the one search entry (SuiteAppProps.searchQuery), and the
  // in-module field is hidden. Copy the pill text into the same query state, so the existing 250 ms
  // debounce and the list filter apply. Only a change of the pill text is applied, so typing in the
  // in-module field after a resize to a tablet is never overwritten.
  const lastPillQuery = useRef('');
  useEffect(() => {
    const next = pillQueryAction({ phone, pillQuery: searchQuery, lastPillQuery: lastPillQuery.current, localQuery: query });
    lastPillQuery.current = next.lastPillQuery;
    if (next.apply) setQuery(next.query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, searchQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => clearPhotoCache, []);

  const filterKey = filter.kind === 'category' ? `c:${filter.name}` : filter.kind;
  const chromeLocked = peopleChromeLocked({
    searchFocused,
    dialogOpen: Boolean(editor || confirmDelete),
    menuOpen,
    loading,
    hasError: Boolean(error),
    empty: !loading && !error && contacts.length === 0,
    pane: mobileDetail ? 'detail' : 'list',
  });

  useEffect(() => {
    if (chromeLocked) {
      scrollChromeRef.current = createScrollChromeState();
      onChromeHiddenChange?.(false);
    }
  }, [chromeLocked, onChromeHiddenChange]);

  useEffect(() => {
    scrollChromeRef.current = createScrollChromeState();
    onChromeHiddenChange?.(false);
  }, [filterKey, onChromeHiddenChange, sort]);

  // The shell forced the bars back (a sheet or dialog closed). Rebase this controller, so the next
  // scroll down hides them again. Nothing is reported: the shell is already showing the bars.
  const seenChromeEpoch = useRef(chromeEpoch);
  useEffect(() => {
    const next = rebaseOnChromeEpoch({ seen: seenChromeEpoch.current, current: chromeEpoch, state: scrollChromeRef.current });
    seenChromeEpoch.current = next.seen;
    if (next.rebased) scrollChromeRef.current = next.state;
  }, [chromeEpoch]);

  // External workspace write (e.g. Quanty MCP tool): refetch contacts.
  const refreshSeenRef = useRef(refreshToken);
  useEffect(() => {
    if (refreshSeenRef.current === refreshToken) return;
    refreshSeenRef.current = refreshToken;
    setReloadKey((value) => value + 1);
  }, [refreshToken]);

  const handlePeopleScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      const el = event.currentTarget;
      const prev = scrollChromeRef.current;
      const next = stepScrollChrome(prev, el.scrollTop, {
        lockedVisible: chromeLocked,
        maxScrollTop: el.scrollHeight - el.clientHeight,
      });
      scrollChromeRef.current = next;
      if (next.hidden !== prev.hidden) {
        onChromeHiddenChange?.(next.hidden);
      }
    },
    [chromeLocked, onChromeHiddenChange],
  );

  // First page: reloads on search, filter, sort or an explicit refresh.
  useEffect(() => {
    const id = ++requestRef.current;
    setLoading(true);
    setError(null);
    void listContacts({
      q: debounced,
      favorite: filter.kind === 'favorites',
      category: filter.kind === 'category' ? filter.name : undefined,
      sort,
      limit: PAGE_SIZE,
    })
      .then((page) => {
        if (id !== requestRef.current) return;
        setContacts(page.contacts);
        setTotal(page.total);
        setCursor(page.nextCursor);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (id !== requestRef.current) return;
        setContacts([]);
        setTotal(0);
        setCursor(undefined);
        setError(peopleErrorMessage(cause));
        setLoading(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced, filterKey, sort, reloadKey]);

  const refreshSideData = useCallback(() => {
    void listCategories()
      .then(setCategories)
      .catch(() => setCategories([]));
    void listSuggestions(undefined, 6)
      .then(setSuggestions)
      .catch(() => setSuggestions([]));
  }, []);

  useEffect(() => {
    refreshSideData();
  }, [refreshSideData, reloadKey]);

  const reload = useCallback(() => setReloadKey((value) => value + 1), []);

  async function loadMore() {
    if (!cursor || loadingMore) return;
    const id = requestRef.current;
    setLoadingMore(true);
    try {
      const page = await listContacts({
        q: debounced,
        favorite: filter.kind === 'favorites',
        category: filter.kind === 'category' ? filter.name : undefined,
        sort,
        limit: PAGE_SIZE,
        cursor,
      });
      if (id !== requestRef.current) return;
      setContacts((current) => {
        const seen = new Set(current.map((entry) => entry.id));
        return [...current, ...page.contacts.filter((entry) => !seen.has(entry.id))];
      });
      setCursor(page.nextCursor);
      setTotal(page.total);
    } catch (cause) {
      notify(peopleErrorMessage(cause), 'error');
    } finally {
      setLoadingMore(false);
    }
  }

  const sections = useMemo(() => groupContacts(contacts, sort), [contacts, sort]);

  const letters = useMemo(() => indexLetters(sections.map((section) => section.key)), [sections]);

  // Back from a contact: put the list back where it was and focus the row that was open.
  useLayoutEffect(() => {
    if (mobileDetail) return;
    const el = listScrollRef.current;
    if (el && savedListScroll.current !== null) {
      el.scrollTop = savedListScroll.current;
      savedListScroll.current = null;
    }
    if (returnFocusToRow.current) {
      returnFocusToRow.current = false;
      el?.querySelector<HTMLElement>('.qp-row[aria-current="true"]')?.focus({ preventScroll: true });
    }
  }, [mobileDetail]);

  function replaceContact(next: Contact) {
    setContacts((current) => current.map((entry) => (entry.id === next.id ? next : entry)));
    setSelected((current) => (current && current.id === next.id ? next : current));
  }

  function selectContact(contact: Contact) {
    if (!mobileDetail) savedListScroll.current = listScrollRef.current?.scrollTop ?? null;
    setSelected(contact);
    setMobileDetail(true);
    setDetailOpens((value) => value + 1);
  }

  function closeDetail() {
    returnFocusToRow.current = true;
    setMobileDetail(false);
  }

  async function toggleFavorite(contact: Contact) {
    const next = { ...contact, favorite: !contact.favorite };
    replaceContact(next);
    try {
      const saved = await updateContact(contact.id, { favorite: next.favorite });
      replaceContact(saved);
      if (filter.kind === 'favorites' && !saved.favorite) {
        setContacts((current) => current.filter((entry) => entry.id !== saved.id));
        setTotal((value) => Math.max(0, value - 1));
      }
    } catch (cause) {
      replaceContact(contact);
      notify(peopleErrorMessage(cause), 'error');
    }
  }

  async function confirmRemove() {
    if (!confirmDelete) return;
    setDeleting(true);
    try {
      await deleteContact(confirmDelete.id);
      const removedId = confirmDelete.id;
      setContacts((current) => current.filter((entry) => entry.id !== removedId));
      setTotal((value) => Math.max(0, value - 1));
      setSelected((current) => (current?.id === removedId ? null : current));
      setMobileDetail(false);
      setConfirmDelete(null);
      notify('Contact deleted', 'ok');
      refreshSideData();
    } catch (cause) {
      notify(peopleErrorMessage(cause), 'error');
    } finally {
      setDeleting(false);
    }
  }

  async function addSuggestion(suggestion: ContactSuggestion) {
    try {
      const created = await createContact({
        displayName: suggestion.name || undefined,
        emails: [{ type: 'work', address: suggestion.email }],
      });
      setSuggestions((current) => current.filter((entry) => entry.email !== suggestion.email));
      notify(`${created.displayName} added to contacts`, 'ok');
      setSelected(created);
      reload();
    } catch (cause) {
      notify(peopleErrorMessage(cause), 'error');
    }
  }

  async function onImportFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_VCF_BYTES) {
      notify('That file is too large to import (5 MB max).', 'error');
      return;
    }
    setBusyImport(true);
    try {
      const text = await file.text();
      const result = await importVcf(text);
      notify(
        `Imported ${result.imported} contact${result.imported === 1 ? '' : 's'}${
          result.skipped ? `, skipped ${result.skipped}` : ''
        }`,
        result.imported > 0 ? 'ok' : 'info',
      );
      reload();
    } catch (cause) {
      notify(peopleErrorMessage(cause), 'error');
    } finally {
      setBusyImport(false);
    }
  }

  async function onExport() {
    try {
      await downloadContactsVcf();
    } catch (cause) {
      notify(peopleErrorMessage(cause), 'error');
    }
  }

  function jumpTo(letter: string) {
    document.getElementById(`qp-sec-${letter}`)?.scrollIntoView({ block: 'start' });
  }

  const filtering = debounced.trim() !== '' || filter.kind !== 'all';
  const body = listBody({ loading, hasError: Boolean(error), contactCount: contacts.length });
  const placement = suggestionsPlacement({ body, filtering, suggestionCount: suggestions.length });
  // Center the empty or error message in the visible list area. Not when suggestions follow it:
  // then the message stays at the top and the suggestions come right after.
  const centerState = (body === 'empty' || body === 'error') && placement !== 'below';
  const suggestionsBlock =
    placement === 'hidden' ? null : (
      <section className="qp-suggest" aria-label="Frequently contacted">
        <h3>Frequently contacted</h3>
        {suggestions.slice(0, suggestionRowLimit({ phone, placement: placement === 'below' ? 'below' : 'above', total: suggestions.length })).map((suggestion) => (
          <div className="qp-suggest-row" key={suggestion.email}>
            <ContactAvatar
              size="sm"
              contact={{
                id: suggestion.email,
                hasPhoto: false,
                updatedAt: '',
                displayName: suggestion.name || suggestion.email,
              }}
            />
            <div className="qp-row-text">
              <span className="qp-row-name">{suggestion.name || suggestion.email}</span>
              {suggestion.name ? <span className="qp-row-sub">{suggestion.email}</span> : null}
            </div>
            <button type="button" className="qp-btn qp-sm" onClick={() => void addSuggestion(suggestion)}>
              <Plus size={13} /> Add
            </button>
          </div>
        ))}
      </section>
    );

  return (
    <section className={`qm-people${mobileDetail ? ' qp-show-detail' : ''}`} aria-label="People">
      <header className="qp-bar">
        {phoneLead ? <div className="qp-phone-lead">{phoneLead}</div> : null}
        <h1 className="qp-title">
          <Users size={18} aria-hidden="true" /> People
        </h1>
        <div className="qp-bar-actions">
          <button
            type="button"
            className="qp-btn qp-primary"
            onClick={() => setEditor({ contact: null })}
          >
            <UserPlus size={15} /> New contact
          </button>
          <OverflowMenu
            className="qp-phone-only"
            label="More contact actions"
            onOpenChange={setMenuOpen}
            items={[
              {
                key: 'import',
                label: busyImport ? 'Importing…' : 'Import contacts',
                icon: <Upload size={16} aria-hidden="true" />,
                disabled: busyImport,
                onSelect: () => importRef.current?.click(),
              },
              {
                key: 'export',
                label: 'Export contacts',
                icon: <Download size={16} aria-hidden="true" />,
                onSelect: () => void onExport(),
              },
            ]}
          />
          <input
            ref={importRef}
            type="file"
            accept=".vcf,text/vcard,text/x-vcard"
            hidden
            onChange={(event) => {
              void onImportFile(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
          <button
            type="button"
            className="qp-btn qp-desk-only"
            disabled={busyImport}
            onClick={() => importRef.current?.click()}
          >
            <Upload size={15} /> {busyImport ? 'Importing…' : 'Import'}
          </button>
          <button type="button" className="qp-btn qp-desk-only" onClick={() => void onExport()}>
            <Download size={15} /> Export
          </button>
        </div>
      </header>

      <div className="qp-split">
        <aside className="qp-list-pane" aria-label="Contact list">
          <div className="qp-search qp-desk-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search contacts"
              aria-label="Search contacts"
              value={query}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button type="button" className="qp-icon-btn" aria-label="Clear search" onClick={() => setQuery('')}>
                <X size={14} />
              </button>
            ) : null}
          </div>

          <div className="qp-filters" role="group" aria-label="Filter contacts">
            <button
              type="button"
              className={`qp-chip${filter.kind === 'all' ? ' qp-on' : ''}`}
              aria-pressed={filter.kind === 'all'}
              onClick={() => setFilter({ kind: 'all' })}
            >
              All
            </button>
            <button
              type="button"
              className={`qp-chip${filter.kind === 'favorites' ? ' qp-on' : ''}`}
              aria-pressed={filter.kind === 'favorites'}
              onClick={() => setFilter({ kind: 'favorites' })}
            >
              <Star size={12} /> Favorites
            </button>
            {categories.map((category) => {
              const on = filter.kind === 'category' && filter.name === category.name;
              return (
                <button
                  type="button"
                  key={category.name}
                  className={`qp-chip ${categoryClass(category.color)}${on ? ' qp-on' : ''}`}
                  aria-pressed={on}
                  onClick={() => setFilter({ kind: 'category', name: category.name })}
                >
                  <span className="qp-dot" aria-hidden="true" />
                  {category.name}
                </button>
              );
            })}
          </div>

          <div className="qp-sortbar">
            <label>
              Sort by
              <select value={sort} onChange={(event) => setSort(event.target.value as ContactSort)}>
                {(Object.keys(SORT_LABELS) as ContactSort[]).map((key) => (
                  <option key={key} value={key}>
                    {SORT_LABELS[key]}
                  </option>
                ))}
              </select>
            </label>
            {!loading && !error ? (
              <span className="qp-count" role="status">
                {total} contact{total === 1 ? '' : 's'}
              </span>
            ) : null}
          </div>

          <div className="qp-scroll-wrap">
          <div
            className={`qp-scroll${centerState ? ' qp-scroll-center' : ''}`}
            ref={listScrollRef}
            onScroll={handlePeopleScroll}
          >
            {placement === 'above' ? suggestionsBlock : null}

            {loading ? (
              <ul className="qp-skeleton" aria-busy="true" aria-label="Loading contacts">
                {Array.from({ length: 7 }, (_, index) => (
                  <li key={index}>
                    <span className="qp-sk-circle" />
                    <span className="qp-sk-lines">
                      <span />
                      <span />
                    </span>
                  </li>
                ))}
              </ul>
            ) : error ? (
              <div className="qp-state" role="alert">
                <p className="qp-state-title">Could not load contacts</p>
                <p>{error}</p>
                <button type="button" className="qp-btn" onClick={reload}>
                  <RefreshCw size={14} /> Retry
                </button>
              </div>
            ) : contacts.length === 0 ? (
              <>
              <div className={`qp-state${placement === 'below' ? ' qp-state-compact' : ''}`}>
                <Users size={28} aria-hidden="true" />
                <p className="qp-state-title">{filtering ? 'No contacts found' : 'No contacts yet'}</p>
                <p>
                  {filtering
                    ? 'Try a different search or filter.'
                    : 'Add someone you write to often, or import a .vcf file.'}
                </p>
                {!filtering ? (
                  <button
                    type="button"
                    className="qp-btn qp-primary qp-desk-only"
                    onClick={() => setEditor({ contact: null })}
                  >
                    <UserPlus size={15} /> New contact
                  </button>
                ) : null}
              </div>
              {placement === 'below' ? suggestionsBlock : null}
              </>
            ) : (
              <>
                {sections.map((section) => (
                  <section key={section.key} className="qp-section-group" aria-label={section.key}>
                    <h3 className="qp-letter" id={`qp-sec-${section.key}`}>
                      {section.key}
                    </h3>
                    <ul className="qp-rows">
                      {section.items.map((contact) => {
                        const email = primaryEmail(contact);
                        const sub = contactSubtitle(contact, email ?? '', sort);
                        return (
                          <li key={contact.id}>
                            <button
                              type="button"
                              className={`qp-row${selected?.id === contact.id ? ' qp-selected' : ''}`}
                              aria-current={selected?.id === contact.id ? 'true' : undefined}
                              onClick={() => selectContact(contact)}
                            >
                              <ContactAvatar contact={contact} size="md" />
                              <span className="qp-row-text">
                                <span className="qp-row-name">{contact.displayName}</span>
                                {sub ? <span className="qp-row-sub">{sub}</span> : null}
                              </span>
                              {contact.favorite ? (
                                <Star size={13} className="qp-star-fill" aria-label="Favorite" />
                              ) : null}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
                {cursor ? (
                  <div className="qp-more">
                    <button type="button" className="qp-btn" disabled={loadingMore} onClick={() => void loadMore()}>
                      {loadingMore ? 'Loading…' : 'Load more'}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>

          {letters.length > 1 ? (
            <nav className="qp-index" aria-label="Jump to letter">
              {letters.map((letter) => (
                <button type="button" key={letter} onClick={() => jumpTo(letter)}>
                  {letter}
                </button>
              ))}
            </nav>
          ) : null}
          </div>
        </aside>

        <div className="qp-detail-pane" onScroll={handlePeopleScroll}>
          {selected ? (
            <ContactDetail
              contact={selected}
              categories={categories}
              focusKey={phone ? detailOpens : 0}
              onBack={closeDetail}
              onEmail={(address) => onCompose?.({ to: [address] })}
              onSearchMail={(address) => onNavigate?.('mail', { query: address })}
              onToggleFavorite={(contact) => void toggleFavorite(contact)}
              onEdit={(contact) => setEditor({ contact })}
              onDelete={setConfirmDelete}
            />
          ) : (
            <div className="qp-state qp-empty-detail">
              <Users size={36} aria-hidden="true" />
              <p className="qp-state-title">Select a contact</p>
              <p>Choose someone from the list to see their details.</p>
            </div>
          )}
        </div>
      </div>

      {editor ? (
        <ContactEditor
          contact={editor.contact}
          seed={editor.seed}
          categories={categories}
          onClose={() => setEditor(null)}
          onCategoriesChanged={refreshSideData}
          onSaved={(saved) => {
            const wasNew = editor.contact === null;
            setEditor(null);
            setSelected(saved);
            if (wasNew) setMobileDetail(true);
            notify(wasNew ? 'Contact created' : 'Contact saved', 'ok');
            reload();
          }}
        />
      ) : null}

      {confirmDelete ? (
        <Dialog
          title="Delete contact"
          onClose={() => (deleting ? undefined : setConfirmDelete(null))}
          footer={
            <>
              <button type="button" className="qp-btn" disabled={deleting} onClick={() => setConfirmDelete(null)}>
                Cancel
              </button>
              <button type="button" className="qp-btn qp-danger-fill" disabled={deleting} onClick={() => void confirmRemove()}>
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </>
          }
        >
          <p>
            Delete <strong>{confirmDelete.displayName}</strong> from your contacts? This cannot be undone.
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}
