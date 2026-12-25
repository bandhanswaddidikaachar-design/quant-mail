'use client';

import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Bold,
  CalendarClock,
  CalendarDays,
  Check,
  ChevronDown,
  Eraser,
  Heading2,
  Italic,
  Link2,
  List,
  ListOrdered,
  Maximize2,
  Minimize2,
  Minus,
  Paperclip,
  Send,
  Trash2,
  Underline,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getThread, type MailAccount } from '@/lib/api';
import { avatarInitials } from '@/lib/avatar';
import {
  composeErrorMessage,
  deleteDraft,
  getComposePrefs,
  getDraft,
  getFreeSlots,
  isValidEmail,
  MAX_ATTACHMENT_TOTAL_BYTES,
  saveDraft,
  searchContacts,
  sendComposedMail,
  type ComposeImportance,
  type ComposeSendPayload,
  type ContactSuggestion,
} from '@/lib/api-compose';
import {
  buildReplyContext,
  findReplyTarget,
  firstInvalidField,
  minimizedBodyText,
  optionId,
  quickScheduleTime,
  resolvedTimeLabel,
  shouldAutosave,
  trapFocusIndex,
  type RecipientFieldName,
} from '@/lib/compose-assist';
import type { NotifyKind } from './ThreadView';
import { ComposeQuantyBar } from './AiAssistBar';

export interface ComposeAttachment {
  filename: string;
  contentType: string;
  sizeBytes: number;
  contentBase64: string;
}

export interface ComposePrefill {
  accountId?: string;
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  draftId?: string;
  attachments?: ComposeAttachment[];
}

interface ComposeModalProps {
  open: boolean;
  prefill: ComposePrefill | null;
  accounts: MailAccount[];
  defaultFrom: string;
  onClose: () => void;
  onSent: (message: string, undo?: ComposeUndo) => void;
  notify: (message: string, kind?: NotifyKind) => void;
}

/** Describes a held (undo-send) message so the host can offer "Undo". */
export interface ComposeUndo {
  jobId: string;
  seconds: number;
  /** Epoch ms when the server dispatches the held message. */
  sendAt?: number;
  restore: ComposePrefill;
}

type ScheduleMode = 'now' | 'plus1h' | 'tomorrow' | 'custom';
type MenuName = 'send' | 'importance' | 'link' | null;

const SLOT_DAYS = 7;

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
const SLOT_LIMIT = 6;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function textToHtml(text: string): string {
  if (!text) return '';
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line ? `<div>${escapeHtml(line)}</div>` : '<div><br></div>'))
    .join('');
}

function signatureHtml(signature: string): string {
  const lines = signature
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => escapeHtml(line))
    .join('<br>');
  return `<div data-qm-signature="1"><br>${lines}</div>`;
}

function buildInitialHtml(body: string | undefined, signature: string | null): string {
  const lead = '<div><br></div>';
  if (!signature) return textToHtml(body ?? '');
  return `${lead}${signatureHtml(signature)}${body ? `<div><br></div>${textToHtml(body)}` : ''}`;
}

const ALLOWED_TAGS = new Set([
  'A', 'B', 'STRONG', 'I', 'EM', 'U', 'BR', 'P', 'DIV', 'SPAN', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'BLOCKQUOTE',
]);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'FORM', 'INPUT', 'BUTTON']);

function isSafeHref(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href.trim());
}

/** Keeps a small set of formatting tags; drops scripts, styles, handlers and unsafe links. */
function sanitizeHtml(html: string): string {
  if (typeof DOMParser === 'undefined') return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) continue;
      if (child.nodeType !== 1) {
        child.parentNode?.removeChild(child);
        continue;
      }
      const el = child as Element;
      if (DROP_TAGS.has(el.tagName)) {
        el.remove();
        continue;
      }
      walk(el);
      if (!ALLOWED_TAGS.has(el.tagName)) {
        el.replaceWith(...Array.from(el.childNodes));
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const keep = el.tagName === 'A' && attr.name === 'href' && isSafeHref(attr.value);
        if (!keep) el.removeAttribute(attr.name);
      }
      if (el.tagName === 'A') {
        if (!el.getAttribute('href')) {
          el.replaceWith(...Array.from(el.childNodes));
        } else {
          el.setAttribute('rel', 'noopener noreferrer');
          el.setAttribute('target', '_blank');
        }
      }
    }
  };
  walk(doc.body);
  return doc.body.innerHTML.trim();
}

function normalizeUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  return isSafeHref(candidate) ? candidate : null;
}

function splitRecipients(value: string): string[] {
  return value
    .split(/[,;\n]/)
    .map((part) => part.trim().replace(/^<|>$/g, ''))
    .filter((part) => part.length > 0);
}

function tomorrowAtNine(): Date {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date;
}

function toLocalInput(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

function formatSlots(slots: Array<{ start: string; end: string }>): string {
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const items = slots.map((slot) => {
    const start = new Date(slot.start);
    const end = new Date(slot.end);
    return `<li>${escapeHtml(day.format(start))}, ${escapeHtml(time.format(start))} - ${escapeHtml(time.format(end))}</li>`;
  });
  return `<div><b>Available times</b></div><ul>${items.join('')}</ul><div><br></div>`;
}

/** Picks up to `limit` slots, spreading them over different days before repeating a day. */
function pickSlots(slots: Array<{ start: string; end: string }>, limit: number): Array<{ start: string; end: string }> {
  const byDay = new Map<string, Array<{ start: string; end: string }>>();
  for (const slot of slots) {
    const key = new Date(slot.start).toDateString();
    const list = byDay.get(key) ?? [];
    list.push(slot);
    byDay.set(key, list);
  }
  const picked: Array<{ start: string; end: string }> = [];
  const lists = Array.from(byDay.values());
  for (let round = 0; picked.length < limit && round < 3; round += 1) {
    for (const list of lists) {
      const slot = list[round];
      if (slot) picked.push(slot);
      if (picked.length >= limit) break;
    }
  }
  return picked.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
}

/* ------------------------------------------------------------------ */
/* Recipient field (chips + autocomplete)                              */
/* ------------------------------------------------------------------ */

interface RecipientFieldProps {
  id: string;
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  autoFocus?: boolean;
  trailing?: React.ReactNode;
  onSubmitShortcut?: () => void;
}

function RecipientField({ id, label, values, onChange, autoFocus, trailing, onSubmitShortcut }: RecipientFieldProps) {
  const [text, setText] = useState('');
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const requestRef = useRef(0);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    const query = text.trim();
    if (query.length < 1 || query.includes('@') && query.includes('.') && query.length > 40) {
      setSuggestions([]);
      return;
    }
    const ticket = requestRef.current + 1;
    requestRef.current = ticket;
    const timer = window.setTimeout(() => {
      searchContacts(query, 6)
        .then((found) => {
          if (requestRef.current !== ticket) return;
          setSuggestions(found.filter((item) => !values.some((value) => value.toLowerCase() === item.email.toLowerCase())));
          setActive(0);
        })
        .catch(() => {
          if (requestRef.current === ticket) setSuggestions([]);
        });
    }, 160);
    return () => window.clearTimeout(timer);
  }, [text, values]);

  const commit = useCallback(
    (raw: string): string[] => {
      const parts = splitRecipients(raw);
      if (parts.length === 0) return values;
      const next = [...values];
      for (const part of parts) {
        if (!next.some((value) => value.toLowerCase() === part.toLowerCase())) next.push(part);
      }
      onChange(next);
      setText('');
      setSuggestions([]);
      return next;
    },
    [onChange, values],
  );

  const pick = (suggestion: ContactSuggestion): void => {
    commit(suggestion.email);
    inputRef.current?.focus();
  };

  return (
    <div className="qc-row qc-row-recipients">
      <label className="qc-row-label" htmlFor={id}>
        {label}
      </label>
      <div className="qc-chips" onMouseDown={(event) => event.target === event.currentTarget && (event.preventDefault(), inputRef.current?.focus())}>
        {values.map((value, index) => {
          const valid = isValidEmail(value);
          return (
            <span key={`${value}-${index}`} className={`qc-chip${valid ? '' : ' is-invalid'}`} title={valid ? value : `${value} is not a valid address`}>
              <span className="qc-chip-text">{value}</span>
              {valid ? null : <span className="sr-only">, invalid address</span>}
              <button
                type="button"
                className="qc-chip-x"
                aria-label={`Remove ${value}`}
                onClick={() => onChange(values.filter((_, position) => position !== index))}
              >
                <X size={12} aria-hidden />
              </button>
            </span>
          );
        })}
        <div className="qc-chip-input-wrap">
          <input
            id={id}
            ref={inputRef}
            className="qc-chip-input"
            value={text}
            onChange={(event) => {
              const next = event.target.value;
              if (/[,;]$/.test(next)) commit(next);
              else setText(next);
            }}
            onBlur={() => {
              if (text.trim()) commit(text);
            }}
            onPaste={(event) => {
              const pasted = event.clipboardData.getData('text');
              if (/[,;\n]/.test(pasted)) {
                event.preventDefault();
                commit(pasted);
              }
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                commit(text);
                if (onSubmitShortcut) window.setTimeout(onSubmitShortcut, 0);
                return;
              }
              if (event.key === 'ArrowDown' && suggestions.length > 0) {
                event.preventDefault();
                setActive((current) => (current + 1) % suggestions.length);
              } else if (event.key === 'ArrowUp' && suggestions.length > 0) {
                event.preventDefault();
                setActive((current) => (current - 1 + suggestions.length) % suggestions.length);
              } else if (event.key === 'Enter' || event.key === 'Tab') {
                if (suggestions.length > 0 && text.trim()) {
                  event.preventDefault();
                  const choice = suggestions[active] ?? suggestions[0];
                  if (choice) pick(choice);
                } else if (text.trim()) {
                  event.preventDefault();
                  commit(text);
                }
              } else if (event.key === 'Escape' && (suggestions.length > 0 || text)) {
                event.preventDefault();
                event.stopPropagation();
                setSuggestions([]);
              } else if (event.key === 'Backspace' && !text && values.length > 0) {
                onChange(values.slice(0, -1));
              }
            }}
            autoComplete="off"
            spellCheck={false}
            role="combobox"
            aria-expanded={suggestions.length > 0}
            aria-autocomplete="list"
            aria-controls={`${id}-list`}
            aria-invalid={values.some((value) => !isValidEmail(value)) || undefined}
            aria-activedescendant={suggestions.length > 0 ? optionId(id, active) : undefined}
          />
          {suggestions.length > 0 ? (
            <ul className="qc-suggest" id={`${id}-list`} role="listbox">
              {suggestions.map((item, index) => (
                <li key={item.email} id={optionId(id, index)} role="option" aria-selected={index === active}>
                  <button
                    type="button"
                    tabIndex={-1}
                    className={`qc-suggest-item${index === active ? ' is-active' : ''}`}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      pick(item);
                    }}
                    onMouseEnter={() => setActive(index)}
                  >
                    <span className="qc-suggest-avatar" aria-hidden>
                      {(item.name || item.email).trim().charAt(0).toUpperCase()}
                    </span>
                    <span className="qc-suggest-text">
                      <span className="qc-suggest-name">{item.name || item.email}</span>
                      {item.name ? <span className="qc-suggest-mail">{item.email}</span> : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
      {trailing ? <div className="qc-row-trailing">{trailing}</div> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Compose window                                                      */
/* ------------------------------------------------------------------ */

export default function ComposeModal({
  open,
  prefill,
  accounts,
  defaultFrom,
  onClose,
  onSent,
  notify,
}: ComposeModalProps) {
  const [to, setTo] = useState<string[]>([]);
  const [cc, setCc] = useState<string[]>([]);
  const [bcc, setBcc] = useState<string[]>([]);
  const [from, setFrom] = useState('');
  const [subject, setSubject] = useState('');
  const [attachments, setAttachments] = useState<ComposeAttachment[]>([]);
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>('now');
  const [customSchedule, setCustomSchedule] = useState(() => toLocalInput(tomorrowAtNine()));
  const [importance, setImportance] = useState<ComposeImportance>('normal');
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [sending, setSending] = useState(false);
  const [busyAction, setBusyAction] = useState<'slots' | null>(null);
  /** Plain-text message being answered, sent to Quanty draft assist as replyContext. */
  const [replyContext, setReplyContext] = useState<string | undefined>(undefined);
  /** Editor and subject as they were before the last Quanty Apply, so Apply can be undone. */
  const [quantyUndo, setQuantyUndo] = useState<{ subject: string; html: string } | null>(null);
  const [autosaveFailed, setAutosaveFailed] = useState(false);
  /** Bumped on every (re)open so ComposeQuantyBar drops a stale suggestion from the previous message. */
  const [session, setSession] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuName>(null);
  /** Clock reading taken when the send menu opens, so the resolved times it shows stay put while it is open. */
  const [menuNow, setMenuNow] = useState(() => new Date());
  const [expanded, setExpanded] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [editorEmpty, setEditorEmpty] = useState(true);
  const [bodyText, setBodyText] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [active, setActive] = useState({ bold: false, italic: false, underline: false, ul: false, ol: false });
  const [dragging, setDragging] = useState(false);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const touchedRef = useRef(false);
  const dirtyRef = useRef(false);
  /** Set on discard so a late autosave cannot recreate a deleted draft. */
  const closedRef = useRef(false);
  /** Element focused before the composer opened; focus returns there on close. */
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  /** Draft id from the prefill or created by autosave. */
  const draftIdRef = useRef<string | undefined>(undefined);
  /** True when autosave created the draft, so Discard should delete it. */
  const autoCreatedRef = useRef(false);
  const autosavingRef = useRef(false);
  const draftScope = useRef<AbortController | null>(null);
  const [autosavedAt, setAutosavedAt] = useState<Date | null>(null);
  const undoSecondsRef = useRef<number | null>(null);
  const savedRange = useRef<Range | null>(null);
  const sendRef = useRef<() => void>(() => undefined);
  /** Synchronous guard so a second Send/Save before re-render is ignored. */
  const inFlightRef = useRef(false);
  const uid = useMemo(() => `qc-${Math.random().toString(36).slice(2, 8)}`, []);

  /** Moves focus to a recipient input after React has rendered it. */
  const focusField = useCallback(
    (field: RecipientFieldName) => {
      window.setTimeout(() => document.getElementById(`${uid}-${field}`)?.focus(), 0);
    },
    [uid],
  );

  /** Cc and Bcc open separately, each with its own link on the To row. */
  const revealField = useCallback(
    (field: RecipientFieldName) => {
      if (field === 'cc') setShowCc(true);
      if (field === 'bcc') setShowBcc(true);
      focusField(field);
    },
    [focusField],
  );

  const touch = useCallback(() => {
    touchedRef.current = true;
    dirtyRef.current = true;
  }, []);

  const syncEmpty = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const sig = editor.querySelector('[data-qm-signature]');
    const hasText = (editor.innerText ?? '').replace(/\u200b/g, '').trim().length > (sig ? 0 : 0);
    const onlySignature = Boolean(sig) && (editor.innerText ?? '').trim() === (sig as HTMLElement).innerText.trim();
    setEditorEmpty(!hasText || onlySignature);
  }, []);

  /** Plain user-written body (signature excluded) kept in sync for Quanty draft assist. */
  const syncBodyText = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const clone = editor.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[data-qm-signature]').forEach((node) => node.remove());
    setBodyText((clone.innerText ?? clone.textContent ?? '').replace(/\u200b/g, '').trim());
  }, []);

  const placeCaretAtStart = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.setStart(editor, 0);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  }, []);

  /* Reset when opened. */
  useEffect(() => {
    if (!open) return;
    touchedRef.current = false;
    dirtyRef.current = false;
    closedRef.current = false;
    setSession((value) => value + 1);
    setReplyContext(undefined);
    setQuantyUndo(null);
    setAutosaveFailed(false);
    const scope = new AbortController();
    draftScope.current = scope;
    draftIdRef.current = prefill?.draftId;
    autoCreatedRef.current = false;
    setAutosavedAt(null);
    undoSecondsRef.current = null;
    setTo(prefill?.to ?? []);
    setCc(prefill?.cc ?? []);
    setBcc(prefill?.bcc ?? []);
    const prefillFrom =
      prefill?.from ||
      (prefill?.accountId ? accounts.find((account) => account.accountId === prefill.accountId)?.email : undefined);
    setFrom(prefillFrom || defaultFrom || accounts[0]?.email || '');
    setSubject(prefill?.subject ?? '');
    setBodyText(prefill?.body ?? '');
    setAttachments(prefill?.attachments ?? []);
    setScheduleMode('now');
    setCustomSchedule(toLocalInput(tomorrowAtNine()));
    setImportance('normal');
    setShowCc((prefill?.cc ?? []).length > 0);
    setShowBcc((prefill?.bcc ?? []).length > 0);
    setError(null);
    setSending(false);
    setBusyAction(null);
    setMenu(null);
    setExpanded(false);
    setMinimized(false);
    setConfirmClose(false);
    setLinkUrl('');

    const editor = editorRef.current;
    if (editor) {
      editor.innerHTML = buildInitialHtml(prefill?.body, null);
      setEditorEmpty(!(prefill?.body ?? '').trim());
      if ((prefill?.to ?? []).length > 0) window.setTimeout(placeCaretAtStart, 0);
    }

    let cancelled = false;
    const needsDraftHydration =
      Boolean(prefill?.draftId) &&
      prefill?.to === undefined &&
      prefill?.subject === undefined &&
      prefill?.body === undefined &&
      prefill?.attachments === undefined;
    if (needsDraftHydration && prefill?.draftId) {
      getDraft(prefill.draftId)
        .then((draft) => {
          if (cancelled || touchedRef.current || !draft) return;
          if (draft.from) setFrom(draft.from);
          setTo(draft.to ?? []);
          setCc(draft.cc ?? []);
          setBcc(draft.bcc ?? []);
          setShowCc((draft.cc ?? []).length > 0);
          setShowBcc((draft.bcc ?? []).length > 0);
          setSubject(draft.subject ?? '');
          setBodyText(draft.body ?? '');
          setAttachments(
            (draft.attachments ?? [])
              .filter((a): a is typeof a & { contentBase64: string } =>
                typeof a.contentBase64 === 'string' && a.contentBase64.length > 0)
              .map((a) => ({
                filename: a.filename,
                contentType: a.contentType || 'application/octet-stream',
                sizeBytes: a.sizeBytes,
                contentBase64: a.contentBase64,
              })),
          );
          const current = editorRef.current;
          if (current) {
            current.innerHTML = buildInitialHtml(draft.body, null);
            setEditorEmpty(!(draft.body ?? '').trim());
          }
        })
        .catch(() => {
          if (!cancelled) setError('Could not load saved draft.');
        });
    }
    if (prefill?.threadId && prefill.inReplyTo) {
      getThread(prefill.threadId)
        .then((thread) => {
          if (cancelled || !thread) return;
          setReplyContext(buildReplyContext(findReplyTarget(thread.messages, prefill.inReplyTo)));
        })
        .catch(() => undefined);
    }
    getComposePrefs()
      .then((prefs) => {
        if (cancelled) return;
        undoSecondsRef.current = prefs.undoSendSeconds;
        const signature = prefs.signature?.trim();
        const current = editorRef.current;
        if (prefs.signatureEnabled && signature && !prefill?.draftId && !touchedRef.current && current) {
          const hadFocus = document.activeElement === current;
          current.innerHTML = buildInitialHtml(prefill?.body, prefs.signature ?? '');
          setEditorEmpty(!(prefill?.body ?? '').trim());
          if (hadFocus) placeCaretAtStart();
        }
      })
      .catch(() => {
        undoSecondsRef.current = null;
      });
    return () => {
      cancelled = true;
      scope.abort();
    };
    // `accounts` is read only for the initial From value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, prefill, defaultFrom, placeCaretAtStart]);

  /* Return focus to whatever opened the composer when it closes. A layout effect captures the opener before child effects (To autofocus) run. */
  useLayoutEffect(() => {
    if (!open) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (target && target.isConnected) window.setTimeout(() => target.focus(), 0);
    };
  }, [open]);

  /* Move focus into the unsaved-message prompt when it appears. */
  useEffect(() => {
    if (confirmClose) confirmRef.current?.querySelector<HTMLElement>('button')?.focus();
  }, [confirmClose]);

  /* Close menus on outside press. */
  useEffect(() => {
    if (!open || !menu) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest('[data-qc-menu]')) setMenu(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menu, open]);

  /* Toolbar state follows the caret. */
  useEffect(() => {
    if (!open) return;
    const onSelection = () => {
      const editor = editorRef.current;
      const selection = window.getSelection();
      if (!editor || !selection || selection.rangeCount === 0 || !editor.contains(selection.anchorNode)) return;
      savedRange.current = selection.getRangeAt(0).cloneRange();
      try {
        setActive({
          bold: document.queryCommandState('bold'),
          italic: document.queryCommandState('italic'),
          underline: document.queryCommandState('underline'),
          ul: document.queryCommandState('insertUnorderedList'),
          ol: document.queryCommandState('insertOrderedList'),
        });
      } catch {
        /* queryCommandState can throw in some engines; the toolbar just stays inactive. */
      }
    };
    document.addEventListener('selectionchange', onSelection);
    return () => document.removeEventListener('selectionchange', onSelection);
  }, [open]);

  const scheduledAt = useCallback((): string | undefined => {
    if (scheduleMode === 'plus1h') return quickScheduleTime('plus1h', new Date()).toISOString();
    if (scheduleMode === 'tomorrow') return quickScheduleTime('tomorrow', new Date()).toISOString();
    if (scheduleMode === 'custom') {
      const parsed = new Date(customSchedule);
      return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
    }
    return undefined;
  }, [customSchedule, scheduleMode]);

  const readBody = useCallback((): { text: string; html: string } => {
    const editor = editorRef.current;
    if (!editor) return { text: '', html: '' };
    const text = minimized
      ? minimizedBodyText(editor.innerHTML)
      : (editor.innerText ?? '').replace(/\u200b/g, '').replace(/\n{3,}/g, '\n\n').trim();
    const html = text ? sanitizeHtml(editor.innerHTML) : '';
    return { text, html };
  }, [minimized]);

  const buildPayload = useCallback((): ComposeSendPayload => {
    const { text, html } = readBody();
    const payload: ComposeSendPayload = {
      from: from || defaultFrom || accounts[0]?.email,
      to,
      cc,
      bcc,
      subject: subject.trim(),
      body: text,
      attachments: attachments.map((attachment) => ({
        filename: attachment.filename,
        contentType: attachment.contentType,
        sizeBytes: attachment.sizeBytes,
        contentBase64: attachment.contentBase64,
      })),
    };
    if (html) payload.htmlBody = html;
    const chosen = accounts.find((account) => account.email === payload.from);
    if (chosen && (payload.from !== defaultFrom || prefill?.threadId || prefill?.accountId || prefill?.draftId)) {
      payload.accountId = chosen.accountId;
    } else if (prefill?.accountId && accounts.some((account) => account.accountId === prefill.accountId)) {
      payload.accountId = prefill.accountId;
    }
    if (importance !== 'normal') payload.importance = importance;
    if (prefill?.threadId) payload.threadId = prefill.threadId;
    if ((prefill?.inReplyTo ?? '') !== '') payload.inReplyTo = prefill?.inReplyTo;
    if (prefill?.references && prefill.references.length > 0) payload.references = prefill.references;
    if (draftIdRef.current) payload.draftId = draftIdRef.current;
    const schedule = scheduledAt();
    if (schedule) payload.scheduledAt = schedule;
    return payload;
  }, [accounts, attachments, bcc, cc, defaultFrom, from, importance, prefill, readBody, scheduledAt, subject, to]);

  const addFiles = useCallback(
    (files: FileList | File[] | null) => {
      if (!files) return;
      const list = Array.from(files);
      let running = attachments.reduce((sum, item) => sum + item.sizeBytes, 0);
      list.forEach((file) => {
        if (running + file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
          notify(`${file.name} was not added: attachments together must stay under 20 MB.`, 'error');
          return;
        }
        running += file.size;
        touch();
        const reader = new FileReader();
        reader.onload = () => {
          const result = typeof reader.result === 'string' ? reader.result : '';
          const separator = result.indexOf(',');
          const contentBase64 = separator >= 0 ? result.slice(separator + 1) : result;
          setAttachments((current) => [
            ...current,
            {
              filename: file.name,
              contentType: file.type || 'application/octet-stream',
              sizeBytes: file.size,
              contentBase64,
            },
          ]);
        };
        reader.onerror = () => notify(`Could not read ${file.name}.`, 'error');
        reader.readAsDataURL(file);
      });
    },
    [attachments, notify, touch],
  );

  const handleSend = useCallback(async () => {
    // The ref closes the gap before `sending` re-renders (e.g. Ctrl+Enter pressed twice quickly).
    if (sending || inFlightRef.current) return;
    const payload = buildPayload();
    if (payload.to.length === 0 && (payload.cc?.length ?? 0) === 0 && (payload.bcc?.length ?? 0) === 0) {
      setError('Add at least one recipient.');
      return;
    }
    const invalid = firstInvalidField({ to: payload.to, cc: payload.cc ?? [], bcc: payload.bcc ?? [] });
    if (invalid) {
      setError(`"${invalid.address}" is not a valid email address.`);
      revealField(invalid.field);
      return;
    }
    if (payload.scheduledAt && new Date(payload.scheduledAt).getTime() <= Date.now()) {
      setError('Pick a send time in the future.');
      return;
    }
    inFlightRef.current = true;
    setSending(true);
    setError(null);
    try {
      let undoSendSeconds = 0;
      if (!payload.scheduledAt) {
        if (undoSecondsRef.current !== null) {
          undoSendSeconds = undoSecondsRef.current;
        } else {
          try {
            undoSendSeconds = (await getComposePrefs()).undoSendSeconds;
          } catch {
            undoSendSeconds = 0;
          }
        }
      }
      const outcome = await sendComposedMail({
        ...payload,
        undoSendSeconds: undoSendSeconds > 0 ? undoSendSeconds : undefined,
      });
      if (outcome.kind === 'pending') {
        onSent('Sending...', {
          jobId: outcome.jobId,
          seconds: undoSendSeconds,
          sendAt: outcome.sendAt,
          restore: {
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            body: payload.body,
            inReplyTo: payload.inReplyTo,
            references: payload.references,
            draftId: payload.draftId,
            threadId: payload.threadId,
            attachments: payload.attachments,
          },
        });
      } else if (outcome.kind === 'scheduled' || payload.scheduledAt) {
        const when = payload.scheduledAt ? resolvedTimeLabel(new Date(payload.scheduledAt), new Date()) : null;
        onSent(when ? `Scheduled for ${when}` : 'Scheduled');
      } else {
        onSent('Email sent');
      }
      onClose();
    } catch (cause) {
      setError(composeErrorMessage(cause, 'Send failed'));
    } finally {
      inFlightRef.current = false;
      setSending(false);
    }
  }, [buildPayload, onClose, onSent, revealField, sending]);

  sendRef.current = () => {
    void handleSend();
  };

  const rememberDraft = useCallback((id: string) => {
    draftIdRef.current = id;
    autoCreatedRef.current = true;
  }, []);

  const handleDraft = useCallback(async () => {
    if (sending || inFlightRef.current || autosavingRef.current) return;
    const payload = buildPayload();
    inFlightRef.current = true;
    setSending(true);
    setError(null);
    try {
      await saveDraft(draftIdRef.current, payload, { signal: draftScope.current?.signal, onCreated: rememberDraft });
      onSent('Saved to Drafts');
      onClose();
    } catch (cause) {
      setError(composeErrorMessage(cause, 'Draft save failed'));
    } finally {
      inFlightRef.current = false;
      setSending(false);
    }
  }, [buildPayload, onClose, onSent, rememberDraft, sending]);

  /* Draft autosave: every 5 s while there are unsaved edits. */
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => {
      if (!dirtyRef.current || autosavingRef.current || sending || closedRef.current) return;
      const payload = buildPayload();
      const hasContent = Boolean(
        payload.to.length > 0 || (payload.cc?.length ?? 0) > 0 || (payload.bcc?.length ?? 0) > 0 || payload.subject || payload.body,
      );
      if (!shouldAutosave({ dirty: dirtyRef.current, autosaving: autosavingRef.current, sending, closed: closedRef.current, hasContent })) return;
      dirtyRef.current = false;
      autosavingRef.current = true;
      const existing = draftIdRef.current;
      // Autosave never schedules; the scheduled time is applied on Send only.
      delete payload.scheduledAt;
      const signal = draftScope.current?.signal;
      saveDraft(existing, payload, { signal, onCreated: rememberDraft })
        .then(() => {
          setAutosavedAt(new Date());
          setAutosaveFailed(false);
        })
        .catch(() => {
          // Retry on the next tick, but never against a different prefill.
          if (!signal?.aborted) {
            dirtyRef.current = true;
            setAutosaveFailed(true);
          }
        })
        .finally(() => {
          autosavingRef.current = false;
        });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [buildPayload, open, rememberDraft, sending]);

  const handleDiscard = useCallback(() => {
    closedRef.current = true;
    // Known limitation (pre-existing): the effect cleanup aborts the draft scope on close, and a first autosave POST
    // that is already in flight cannot be cancelled or have its id captured, so that one draft can remain in Drafts.
    const draftId = draftIdRef.current;
    if (draftId && autoCreatedRef.current) {
      void deleteDraft(draftId).catch(() => undefined);
    }
    onClose();
  }, [onClose]);

  const requestClose = useCallback(() => {
    if (sending) return;
    if (touchedRef.current) {
      setMinimized(false);
      setConfirmClose(true);
      return;
    }
    onClose();
  }, [onClose, sending]);

  /* Rich text commands. */
  const exec = useCallback(
    (command: string, value?: string) => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      const selection = window.getSelection();
      if (savedRange.current && selection && !editor.contains(selection.anchorNode)) {
        selection.removeAllRanges();
        selection.addRange(savedRange.current);
      }
      try {
        document.execCommand('styleWithCSS', false, 'false');
      } catch {
        /* optional */
      }
      document.execCommand(command, false, value);
      touch();
      syncEmpty();
      syncBodyText();
    },
    [syncBodyText, syncEmpty, touch],
  );

  const applyLink = useCallback(() => {
    const url = normalizeUrl(linkUrl);
    if (!url) {
      setError('Enter a web address that starts with http, https or mailto.');
      return;
    }
    setError(null);
    const selection = window.getSelection();
    const collapsed = !savedRange.current || savedRange.current.collapsed;
    if (collapsed) {
      exec('insertHTML', `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
    } else {
      if (selection && savedRange.current) {
        selection.removeAllRanges();
        selection.addRange(savedRange.current);
      }
      exec('createLink', url);
    }
    setLinkUrl('');
    setMenu(null);
  }, [exec, linkUrl]);

  const clearFormatting = useCallback(() => {
    exec('removeFormat');
    exec('formatBlock', 'div');
  }, [exec]);

  const insertAvailability = useCallback(async () => {
    if (busyAction) return;
    setBusyAction('slots');
    setError(null);
    try {
      const start = new Date();
      start.setMinutes(Math.ceil(start.getMinutes() / 30) * 30, 0, 0);
      const end = new Date(start.getTime() + SLOT_DAYS * 86_400_000);
      const slots = await getFreeSlots(start, end, 30);
      if (slots === null) {
        notify('Available times need the calendar, which is not available on this server yet.', 'error');
        return;
      }
      const chosen = pickSlots(slots, SLOT_LIMIT);
      if (chosen.length === 0) {
        notify(`No free 30 minute slots in the next ${SLOT_DAYS} days.`, 'error');
        return;
      }
      exec('insertHTML', formatSlots(chosen));
    } catch (cause) {
      notify(composeErrorMessage(cause, 'Could not load available times.'), 'error');
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, exec, notify]);

  /** The only AI rewrite path: ComposeQuantyBar previews a suggestion, and this runs on its Apply. */
  const applyQuantyDraft = useCallback(
    (next: { subject: string; body: string }) => {
      const editor = editorRef.current;
      if (editor) setQuantyUndo({ subject, html: editor.innerHTML });
      setSubject(next.subject);
      if (editor) {
        const sig = editor.querySelector('[data-qm-signature]');
        editor.innerHTML = `${textToHtml(next.body)}${sig ? sig.outerHTML : ''}`;
      }
      setBodyText(next.body.trim());
      touch();
      syncEmpty();
      setError(null);
    },
    [subject, syncEmpty, touch],
  );

  const undoQuantyDraft = useCallback(() => {
    const editor = editorRef.current;
    if (!quantyUndo || !editor) return;
    editor.innerHTML = quantyUndo.html;
    setSubject(quantyUndo.subject);
    setQuantyUndo(null);
    touch();
    syncEmpty();
    syncBodyText();
    editor.focus();
  }, [quantyUndo, syncBodyText, syncEmpty, touch]);

  const chooseSchedule = (mode: ScheduleMode): void => {
    touch();
    setScheduleMode(mode);
    setMenu(null);
    setError(null);
  };

  const scheduleLabel = (): string => {
    const iso = scheduledAt();
    if (!iso) return 'Pick a date and time';
    return resolvedTimeLabel(new Date(iso), new Date());
  };

  if (!open) return null;

  const title = prefill?.draftId ? 'Edit draft' : prefill?.inReplyTo ? 'Reply' : 'New message';
  const scheduled = scheduleMode !== 'now';
  const fromOptions = accounts.length > 0 ? accounts.map((account) => account.email) : [from || defaultFrom].filter(Boolean);
  const accountEmail = (from || defaultFrom || accounts[0]?.email || '').trim();
  const importanceLabel = importance === 'high' ? 'High importance' : importance === 'low' ? 'Low importance' : null;

  return (
    <div className={`qc-root${expanded ? ' is-expanded' : ''}${minimized ? ' is-minimized' : ''}`}>
      {expanded ? <div className="qc-backdrop" onMouseDown={() => setExpanded(false)} aria-hidden /> : null}
      <div
        ref={rootRef}
        className={`qc-window${dragging ? ' is-dragging' : ''}`}
        role="dialog"
        aria-label={title}
        aria-modal={expanded && !minimized ? true : undefined}
        onKeyDown={(event) => {
          // Popped out over the backdrop, the window is modal: Tab and Shift+Tab stay inside it.
          // Docked in the corner it stays non-modal so the mailbox remains reachable.
          if (event.key === 'Tab' && expanded && !minimized && rootRef.current) {
            const focusable = Array.from(rootRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
              (el) => el.offsetParent !== null,
            );
            const current = focusable.indexOf(document.activeElement as HTMLElement);
            const atEdge = current === -1 || (event.shiftKey ? current === 0 : current === focusable.length - 1);
            if (atEdge) {
              event.preventDefault();
              const next = trapFocusIndex(focusable.length, current, event.shiftKey);
              if (next >= 0) focusable[next]?.focus();
            }
            return;
          }
          if (event.key === 'Escape' && !event.defaultPrevented) {
            event.preventDefault();
            if (menu) setMenu(null);
            else requestClose();
          } else if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            void handleSend();
          }
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(event) => {
          if (event.currentTarget === event.target) setDragging(false);
        }}
        onDrop={(event) => {
          if (event.dataTransfer.files.length > 0) {
            event.preventDefault();
            addFiles(event.dataTransfer.files);
          }
          setDragging(false);
        }}
      >
        <div className="qc-titlebar">
          <span className="qc-title">{subject.trim() || title}</span>
          {accountEmail ? (
            <span className="qc-account-chip" title={`Sending as ${accountEmail}`}>
              <span className="qc-account-avatar" aria-hidden>
                {avatarInitials(accountEmail)}
              </span>
              <span className="qc-account-email">{accountEmail}</span>
            </span>
          ) : null}
          <div className="qc-mobile-send-group">
            <button
              type="button"
              className="qc-icon-btn qc-mobile-attach"
              onClick={() => fileRef.current?.click()}
              aria-label="Attach files"
              title="Attach files"
            >
              <Paperclip size={17} aria-hidden />
            </button>
            <button
              type="button"
              className="qc-mobile-send"
              onClick={() => void handleSend()}
              disabled={sending}
              aria-label={scheduled ? 'Schedule send' : 'Send'}
            >
              {sending ? <span className="qc-spinner" aria-hidden /> : <Send size={14} aria-hidden />}
              <span>{scheduled ? 'Schedule' : 'Send'}</span>
            </button>
          </div>
          <div className="qc-title-actions">
            <button
              type="button"
              className="qc-icon-btn qc-title-opt"
              onClick={() => setMinimized((value) => !value)}
              aria-label={minimized ? 'Restore' : 'Minimize'}
              title={minimized ? 'Restore' : 'Minimize'}
            >
              <Minus size={14} aria-hidden />
            </button>
            <button
              type="button"
              className="qc-icon-btn qc-title-opt"
              onClick={() => {
                setMinimized(false);
                setExpanded((value) => !value);
              }}
              aria-label={expanded ? 'Dock to corner' : 'Pop out'}
              title={expanded ? 'Dock to corner' : 'Pop out'}
            >
              {expanded ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
            </button>
            <button
              type="button"
              className="qc-btn qc-title-discard"
              onClick={handleDiscard}
              disabled={sending}
              aria-label="Discard draft"
              title="Discard draft"
            >
              Discard
            </button>
            <button type="button" className="qc-icon-btn" onClick={requestClose} aria-label="Close" title="Close">
              <X size={14} aria-hidden />
            </button>
          </div>
        </div>

        {/* Minimize hides the body instead of unmounting it, so the editor keeps its text and autosave never reads an empty editor. */}
        {(
          <>
            <div className="qc-body" style={minimized ? { display: 'none' } : undefined}>
              {confirmClose ? (
                <div ref={confirmRef} className="qc-confirm" role="alertdialog" aria-label="Unsaved message">
                  <span>Save this message as a draft before closing?</span>
                  <div className="qc-confirm-actions">
                    <button type="button" className="qc-btn qc-btn-primary" onClick={() => void handleDraft()} disabled={sending}>
                      Save draft
                    </button>
                    <button type="button" className="qc-btn qc-btn-danger" onClick={handleDiscard} disabled={sending}>
                      Discard
                    </button>
                    <button type="button" className="qc-btn qc-btn-quiet" onClick={() => setConfirmClose(false)}>
                      Keep editing
                    </button>
                  </div>
                </div>
              ) : null}

              {fromOptions.length > 1 ? (
                <div className="qc-row">
                  <label className="qc-row-label" htmlFor={`${uid}-from`}>
                    From
                  </label>
                  <select
                    id={`${uid}-from`}
                    className="qc-select"
                    value={from}
                    onChange={(event) => {
                      touch();
                      setFrom(event.target.value);
                    }}
                  >
                    {fromOptions.map((email) => (
                      <option key={email} value={email}>
                        {email}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}

              <RecipientField
                id={`${uid}-to`}
                label="To"
                values={to}
                onChange={(next) => {
                  touch();
                  setTo(next);
                }}
                autoFocus={(prefill?.to ?? []).length === 0}
                onSubmitShortcut={() => sendRef.current()}
                trailing={
                  showCc && showBcc ? undefined : (
                    <span className="qc-cc-links">
                      {showCc ? null : (
                        <button type="button" className="qc-link-btn" onClick={() => revealField('cc')} aria-label="Add Cc recipients">
                          Cc
                        </button>
                      )}
                      {showBcc ? null : (
                        <button type="button" className="qc-link-btn" onClick={() => revealField('bcc')} aria-label="Add Bcc recipients">
                          Bcc
                        </button>
                      )}
                    </span>
                  )
                }
              />
              {showCc ? (
                  <RecipientField
                    id={`${uid}-cc`}
                    label="Cc"
                    values={cc}
                    onChange={(next) => {
                      touch();
                      setCc(next);
                    }}
                    onSubmitShortcut={() => sendRef.current()}
                  />
              ) : null}
              {showBcc ? (
                  <RecipientField
                    id={`${uid}-bcc`}
                    label="Bcc"
                    values={bcc}
                    onChange={(next) => {
                      touch();
                      setBcc(next);
                    }}
                    onSubmitShortcut={() => sendRef.current()}
                  />
              ) : null}

              <div className="qc-row">
                <label className="qc-row-label" htmlFor={`${uid}-subject`}>
                  Subject
                </label>
                <input
                  id={`${uid}-subject`}
                  className="qc-subject"
                  value={subject}
                  onChange={(event) => {
                    touch();
                    setQuantyUndo(null);
                    setSubject(event.target.value);
                  }}
                  placeholder="Add a subject"
                  spellCheck
                />
              </div>

              <div className="qc-format" role="toolbar" aria-label="Formatting">
                <FormatButton label="Bold" active={active.bold} onRun={() => exec('bold')}>
                  <Bold size={15} aria-hidden />
                </FormatButton>
                <FormatButton label="Italic" active={active.italic} onRun={() => exec('italic')}>
                  <Italic size={15} aria-hidden />
                </FormatButton>
                <FormatButton label="Underline" active={active.underline} onRun={() => exec('underline')}>
                  <Underline size={15} aria-hidden />
                </FormatButton>
                <FormatButton label="Heading" onRun={() => exec('formatBlock', 'h2')}>
                  <Heading2 size={15} aria-hidden />
                </FormatButton>
                <span className="qc-sep" aria-hidden />
                <FormatButton label="Bulleted list" active={active.ul} onRun={() => exec('insertUnorderedList')}>
                  <List size={15} aria-hidden />
                </FormatButton>
                <FormatButton label="Numbered list" active={active.ol} onRun={() => exec('insertOrderedList')}>
                  <ListOrdered size={15} aria-hidden />
                </FormatButton>
                <span className="qc-sep" aria-hidden />
                <div className="qc-menu-host" data-qc-menu>
                  <FormatButton
                    label="Insert link"
                    active={menu === 'link'}
                    onRun={() => {
                      const selection = window.getSelection();
                      const editor = editorRef.current;
                      if (selection && editor && selection.rangeCount > 0 && editor.contains(selection.anchorNode)) {
                        savedRange.current = selection.getRangeAt(0).cloneRange();
                      }
                      setMenu((current) => (current === 'link' ? null : 'link'));
                    }}
                  >
                    <Link2 size={15} aria-hidden />
                  </FormatButton>
                  {menu === 'link' ? (
                    <div className="qc-popover qc-link-pop" role="dialog" aria-label="Insert link">
                      <label className="qc-pop-label" htmlFor={`${uid}-url`}>
                        Web address
                      </label>
                      <input
                        id={`${uid}-url`}
                        className="qc-input"
                        value={linkUrl}
                        onChange={(event) => setLinkUrl(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            event.stopPropagation();
                            applyLink();
                          }
                        }}
                        placeholder="https://"
                        autoFocus
                        spellCheck={false}
                      />
                      <div className="qc-pop-actions">
                        <button type="button" className="qc-btn qc-btn-primary" onClick={applyLink}>
                          Insert
                        </button>
                        <button type="button" className="qc-btn qc-btn-quiet" onClick={() => setMenu(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
                <FormatButton label="Clear formatting" onRun={clearFormatting}>
                  <Eraser size={15} aria-hidden />
                </FormatButton>
              </div>

              <div style={{ marginBottom: 8 }}>
                <ComposeQuantyBar key={session} subject={subject} body={bodyText} onApply={applyQuantyDraft} replyContext={replyContext} />
                {quantyUndo ? (
                  <div className="qc-status" role="status">
                    Quanty draft applied.
                    <button type="button" className="qc-link-btn" onClick={undoQuantyDraft}>
                      Undo
                    </button>
                  </div>
                ) : null}
              </div>

              <div className={`qc-editor-wrap${editorEmpty ? ' is-empty' : ''}`}>
                <div
                  ref={editorRef}
                  className="qc-editor"
                  contentEditable
                  suppressContentEditableWarning
                  role="textbox"
                  aria-multiline="true"
                  aria-label="Message body"
                  spellCheck
                  onInput={() => {
                    touch();
                    setQuantyUndo(null);
                    syncEmpty();
                    syncBodyText();
                  }}
                  onPaste={(event) => {
                    event.preventDefault();
                    const html = event.clipboardData.getData('text/html');
                    const plain = event.clipboardData.getData('text/plain');
                    if (html) {
                      const clean = sanitizeHtml(html);
                      if (clean) {
                        exec('insertHTML', clean);
                        return;
                      }
                    }
                    if (plain) exec('insertText', plain);
                  }}
                />
                <span className="qc-placeholder" aria-hidden>
                  Write your message
                </span>
              </div>

              {attachments.length > 0 ? (
                <div className="qc-attachments">
                  {attachments.map((attachment, index) => (
                    <div key={`${attachment.filename}-${index}`} className="qc-attach">
                      <Paperclip size={13} aria-hidden />
                      <span className="qc-attach-name" title={attachment.filename}>
                        {attachment.filename}
                      </span>
                      <span className="qc-attach-size">{Math.max(1, Math.round(attachment.sizeBytes / 1024))} KB</span>
                      <button
                        type="button"
                        className="qc-icon-btn"
                        aria-label={`Remove ${attachment.filename}`}
                        onClick={() => {
                          touch();
                          setAttachments((current) => current.filter((_, position) => position !== index));
                        }}
                      >
                        <X size={13} aria-hidden />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}

              {scheduled || importanceLabel || autosavedAt || autosaveFailed ? (
                <div className="qc-status-bar">
                  {scheduled ? (
                    <span className="qc-status">
                      <CalendarClock size={14} aria-hidden />
                      Scheduled for {scheduleLabel()}
                      {scheduleMode === 'custom' ? (
                        <input
                          type="datetime-local"
                          className="qc-input qc-input-inline"
                          value={customSchedule}
                          min={toLocalInput(new Date())}
                          onChange={(event) => setCustomSchedule(event.target.value)}
                          aria-label="Send date and time"
                        />
                      ) : null}
                      <button type="button" className="qc-link-btn" onClick={() => chooseSchedule('now')}>
                        Send now instead
                      </button>
                    </span>
                  ) : null}
                  {importanceLabel ? (
                    <span className="qc-status">
                      {importance === 'high' ? <ArrowUp size={14} aria-hidden /> : <ArrowDown size={14} aria-hidden />}
                      {importanceLabel}
                    </span>
                  ) : null}
                  {autosaveFailed ? (
                    <span className="qc-autosave" role="status" aria-live="polite">
                      Draft not saved. Retrying.
                    </span>
                  ) : autosavedAt ? (
                    <span className="qc-autosave" role="status" aria-live="polite">
                      Draft saved at {autosavedAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {error ? (
                <div className="qc-error" role="alert">
                  {error}
                </div>
              ) : null}
            </div>

            <div className="qc-foot" role="toolbar" aria-label="Message actions" style={minimized ? { display: 'none' } : undefined}>
              <div className="qc-send-split" data-qc-menu>
                <button
                  type="button"
                  className="qc-send"
                  onClick={() => void handleSend()}
                  disabled={sending}
                  title="Send (Ctrl+Enter)"
                >
                  {sending ? <span className="qc-spinner" aria-hidden /> : <Send size={14} aria-hidden />}
                  <span className="qc-send-label">{scheduled ? 'Schedule' : 'Send'}</span>
                </button>
                <button
                  type="button"
                  className="qc-send-caret"
                  onClick={() => {
                    setMenuNow(new Date());
                    setMenu((current) => (current === 'send' ? null : 'send'));
                  }}
                  aria-haspopup="menu"
                  aria-expanded={menu === 'send'}
                  aria-label="Schedule send options"
                  title="Schedule send"
                  disabled={sending}
                >
                  <ChevronDown size={14} aria-hidden />
                </button>
                {menu === 'send' ? (
                  <div className="qc-popover qc-menu qc-menu-up" role="menu">
                    <div className="qc-menu-title">Schedule send</div>
                    <MenuItem
                      checked={scheduleMode === 'now'}
                      onRun={() => chooseSchedule('now')}
                      label="Send now"
                    />
                    <MenuItem
                      checked={scheduleMode === 'plus1h'}
                      onRun={() => chooseSchedule('plus1h')}
                      label="In 1 hour"
                      detail={resolvedTimeLabel(quickScheduleTime('plus1h', menuNow), menuNow)}
                    />
                    <MenuItem
                      checked={scheduleMode === 'tomorrow'}
                      onRun={() => chooseSchedule('tomorrow')}
                      label="Tomorrow morning"
                      detail={resolvedTimeLabel(quickScheduleTime('tomorrow', menuNow), menuNow)}
                    />
                    <MenuItem
                      checked={scheduleMode === 'custom'}
                      onRun={() => chooseSchedule('custom')}
                      label="Pick date and time"
                    />
                  </div>
                ) : null}
              </div>

              <button
                type="button"
                className="qc-icon-btn qc-foot-btn"
                onClick={() => fileRef.current?.click()}
                aria-label="Attach files"
                title="Attach files"
              >
                <Paperclip size={16} aria-hidden />
              </button>
              <input
                ref={fileRef}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  addFiles(event.target.files);
                  event.target.value = '';
                }}
              />
              <button
                type="button"
                className="qc-icon-btn qc-foot-btn qc-foot-extra"
                onClick={() => void insertAvailability()}
                disabled={busyAction !== null}
                aria-label="Insert available times"
                title="Insert available times"
              >
                {busyAction === 'slots' ? <span className="qc-spinner qc-spinner-dark" aria-hidden /> : <CalendarDays size={16} aria-hidden />}
              </button>

              <div className="qc-menu-host qc-foot-extra" data-qc-menu>
                <button
                  type="button"
                  className={`qc-icon-btn qc-foot-btn${importance !== 'normal' ? ' is-on' : ''}`}
                  onClick={() => setMenu((current) => (current === 'importance' ? null : 'importance'))}
                  aria-haspopup="menu"
                  aria-expanded={menu === 'importance'}
                  aria-label="Set importance"
                  title="Set importance"
                >
                  <AlertCircle size={16} aria-hidden />
                </button>
                {menu === 'importance' ? (
                  <div className="qc-popover qc-menu qc-menu-up" role="menu">
                    <div className="qc-menu-title">Importance</div>
                    {(['high', 'normal', 'low'] as const).map((level) => (
                      <MenuItem
                        key={level}
                        checked={importance === level}
                        onRun={() => {
                          touch();
                          setImportance(level);
                          setMenu(null);
                        }}
                        label={level === 'high' ? 'High' : level === 'low' ? 'Low' : 'Normal'}
                      />
                    ))}
                  </div>
                ) : null}
              </div>

              <span className="qc-spacer" />
              <button type="button" className="qc-btn qc-btn-quiet" onClick={() => void handleDraft()} disabled={sending}>
                Save draft
              </button>
              <button
                type="button"
                className="qc-icon-btn qc-foot-btn"
                onClick={requestClose}
                disabled={sending}
                aria-label="Discard"
                title="Discard"
              >
                <Trash2 size={16} aria-hidden />
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Small presentational pieces                                         */
/* ------------------------------------------------------------------ */

function FormatButton({
  label,
  active,
  onRun,
  children,
}: {
  label: string;
  active?: boolean;
  onRun: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className={`qc-fmt${active ? ' is-on' : ''}`}
      aria-label={label}
      aria-pressed={active ?? false}
      title={label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onRun}
    >
      {children}
    </button>
  );
}

function MenuItem({
  label,
  detail,
  checked,
  onRun,
}: {
  label: string;
  detail?: string;
  checked?: boolean;
  onRun: () => void;
}) {
  return (
    <button type="button" role="menuitem" className="qc-menu-item" onClick={onRun}>
      <span className="qc-menu-check" aria-hidden>
        {checked ? <Check size={14} /> : null}
      </span>
      <span className="qc-menu-label">{label}</span>
      {detail ? <span className="qc-menu-detail">{detail}</span> : null}
    </button>
  );
}
