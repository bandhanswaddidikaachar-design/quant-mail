'use client';

import {
  Archive,
  ArrowLeft,
  CalendarPlus,
  ChevronDown,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock3,
  Download,
  FileText,
  Flag,
  Forward,
  Mail,
  MailOpen,
  MoreHorizontal,
  Paperclip,
  Pin,
  Printer,
  Reply,
  ReplyAll,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  MAIL_CATEGORIES,
  aiReplySuggestions,
  getOwnerId,
  getStoredUser,
  type MailAttachment,
  type MailCategory,
  type MailDraft,
  type MailThreadSummary,
  type StoredMailMessage,
} from '@/lib/api';
import { fetchAttachmentBlob, filesErrorMessage } from '@/lib/api-files';
import { avatarInitials, avatarTone } from '@/lib/avatar';
import { sanitizeMailHtml } from '@/lib/html-sanitizer';
import {
  addTrustedSender,
  canAutoLoadImages,
  isTrustedSender,
  loadTrustedSenders,
  normalizeSenderAddress,
  removeTrustedSender,
  type KeyValueStorage,
} from '@/lib/trusted-image-senders';
import { adaptToDark, fixUnreadableText } from '@/lib/mail-frame-contrast';
import {
  DARK_CANVAS,
  DARK_INK,
  DARK_LINK,
  DARK_QUOTE_RULE,
  DARK_QUOTE_TEXT,
  MAIL_INK,
  isDarkThemeAttribute,
} from '@/lib/mail-contrast';
import { folderLabel, recipientSummary } from '@/lib/reader-gmail';
import {
  EMPTY_EXPANSION,
  attachmentKey,
  collapseOlder,
  expandAll,
  formatAddress,
  hasQuotedHtml,
  HIDE_QUOTED_CSS,
  messageActionRoutes,
  messageSnippet,
  reconcileExpansion,
  splitQuotedText,
  toggleMessage,
  type DetectedEventLike,
  type ExpansionState,
  type MessageAction,
} from '@/lib/thread-reader';
import AddToCalendarDialog, { type AddToCalendarResult } from './AddToCalendarDialog';
import { useMailScrollChrome } from './MailList';
import { ThreadSummaryCard } from './AiAssistBar';
import { QuantMailLogo } from './shell/icons';

export type NotifyKind = 'info' | 'ok' | 'error';

// Automated senders (no-reply, bounces, QuantMail's own welcome mail) get no smart replies.
const SYSTEM_SENDER_RE = /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster)(?:[+.-][^@]*)?@/i;
const QUANTMAIL_SYSTEM_SENDERS = new Set(['founder@quantmail.in', 'no-reply@quantmail.in']);

// Quick one-click replies offered above the reply box whenever no AI chips are shown.
export const QUICK_REPLIES = ['Thanks!', 'Got it, will check.', 'Not at this time.'] as const;

export function isSystemSender(address: string | undefined | null): boolean {
  const normalized = (address ?? '').trim().toLowerCase();
  if (!normalized) return false;
  return QUANTMAIL_SYSTEM_SENDERS.has(normalized) || SYSTEM_SENDER_RE.test(normalized);
}

interface ThreadViewProps {
  thread: MailThreadSummary | null;
  loading: boolean;
  error: string | null;
  category: MailCategory | '';
  onBack: () => void;
  /** Open the previous / next conversation in the list; undefined at the ends. */
  onPrev?: () => void;
  onNext?: () => void;
  onPatch: (patch: { unread?: boolean; flagged?: boolean; pinned?: boolean }, message: string) => void;
  onArchive: () => void;
  onDelete: () => void;
  onSnooze: (minutes: number) => void;
  onCategory: (category: MailCategory) => void;
  onReplySend: (body: string) => Promise<void>;
  onReplyDraft: (body: string) => Promise<void>;
  /** Saved draft linked to this conversation, shown as an inline editable card. */
  draft?: MailDraft | null;
  onDraftSend?: (draftId: string, body: string) => Promise<void>;
  onDraftSave?: (draftId: string, body: string) => Promise<void>;
  onDraftDiscard?: (draftId: string) => Promise<void>;
  /** Open full compose addressed to everyone on the last message. */
  onReplyAll?: () => void;
  /** Open full compose with the last message quoted and its attachments. */
  onForward?: () => void;
  /**
   * Per-message variants: the host opens the composer for the message id it is given.
   * When omitted, per-message Reply/Reply all/Forward are not offered on older messages,
   * because the thread-level handlers only ever act on the latest one.
   */
  onMessageAction?: (action: MessageAction, messageId: string) => void;
  /** Who the inline reply goes to, already resolved (Sent threads reply to their recipients). */
  replyToLabel?: string;
  notify: (message: string, kind?: NotifyKind) => void;
  /** Reports scroll-retracting mobile chrome state while reading a thread. */
  onChromeHiddenChange?: (hidden: boolean) => void;
  /** Shell counter bumped each time it force-shows hidden chrome; the reader rebases its scroll controller on it. */
  chromeEpoch?: number;
  /** Opens the conversational Quanty AI drawer from the reader or summary card. */
  onAskQuanty?: () => void;
}

function formatStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

function formatFullStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * The CSP is defense in depth behind sanitizeMailHtml and the sandbox: no scripts, frames,
 * forms or fetches, and remote images only once the reader chose to show them.
 */
const DOC_WRAPPER = (inner: string, allowRemoteImages: boolean, hideQuoted = false, dark = false): string => {
  // Mail is authored for white paper. In the dark theme the page is a dark canvas (as in Gmail's
  // dark view) and adaptToDark maps the mail's own light panels and dark text to match.
  const p = dark
    ? { canvas: DARK_CANVAS, ink: DARK_INK, link: DARK_LINK, rule: DARK_QUOTE_RULE, quote: DARK_QUOTE_TEXT, scheme: 'dark' }
    : { canvas: '#ffffff', ink: MAIL_INK, link: '#0b72b8', rule: '#d5d9dd', quote: '#5b6169', scheme: 'light' };
  return `<!DOCTYPE html><html><head><meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src cid: data:${allowRemoteImages ? ' https: http:' : ''}; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'" />
<meta name="referrer" content="no-referrer" />
<base target="_blank" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  html { margin: 0; padding: 0; background: ${p.canvas}; color-scheme: ${p.scheme}; }
  body { margin: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 14px; line-height: 1.6; color: ${p.ink}; padding: 16px 18px 20px;
    overflow-wrap: anywhere;
  }
  /* "width:100%" plus padding is common in mail HTML and overflows the frame by the padding,
     which zoom cannot fix because the 100% scales with it. Count padding inside the width. */
  div, section, header, footer, main, article, aside, p, center { box-sizing: border-box; }
  img { max-width: 100%; height: auto; }
  table { max-width: 100%; }
  a { color: ${p.link}; }
  pre { white-space: pre-wrap; font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; }
  blockquote { margin: 0 0 0 12px; padding-left: 12px; border-left: 2px solid ${p.rule}; color: ${p.quote}; }
${hideQuoted ? `  ${HIDE_QUOTED_CSS}\n` : ''}</style></head><body>${inner}</body></html>`;
};

interface RenderedBody {
  mode: 'html' | 'text';
  content: string;
  /** Remote images and tracking pixels held back from this render. */
  blockedImages: number;
  /** The message carries quoted history that can be folded away. */
  hasQuoted: boolean;
}

function bodyFor(message: StoredMailMessage, allowRemoteImages: boolean, showQuoted: boolean, dark = false): RenderedBody {
  if (message.htmlBody && message.htmlBody.trim()) {
    const { safeHtml, blockedTrackersCount } = sanitizeMailHtml(message.htmlBody, {
      blockRemoteImages: !allowRemoteImages,
    });
    const hasQuoted = hasQuotedHtml(safeHtml);
    return {
      mode: 'html',
      content: DOC_WRAPPER(safeHtml, allowRemoteImages, hasQuoted && !showQuoted, dark),
      blockedImages: blockedTrackersCount,
      hasQuoted,
    };
  }
  if (!message.body?.trim()) return { mode: 'text', content: '(empty message body)', blockedImages: 0, hasQuoted: false };
  const split = splitQuotedText(message.body);
  const hasQuoted = split.quoted.length > 0;
  return { mode: 'text', content: hasQuoted && !showQuoted ? split.fresh : message.body, blockedImages: 0, hasQuoted };
}

/** Types a browser could render or run if a download were opened in place. */
const ACTIVE_CONTENT_TYPE_RE = /html|xml|javascript|ecmascript|svg|x-shockwave|pdf/i;
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

/** Sender-supplied content types are untrusted: downloads only ever carry an inert type. */
function safeDownloadType(contentType: string | undefined): string {
  const base = (contentType ?? '').split(';')[0]?.trim() ?? '';
  if (!MIME_TYPE_RE.test(base) || ACTIVE_CONTENT_TYPE_RE.test(base)) return 'application/octet-stream';
  return base.toLowerCase();
}

function isPainted(color: string | undefined): color is string {
  return Boolean(color) && color !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(color ?? '');
}

/**
 * Dark or coloured newsletters paint their own background (on <body> or on a full-width
 * wrapper table). Extend that colour to the frame edges so the message doesn't sit inside
 * a white rim. Plain mail keeps the white sheet from DOC_WRAPPER.
 */
function matchBackground(frame: HTMLIFrameElement, doc: Document): void {
  const view = doc.defaultView;
  if (!view) return;
  const body = doc.body;
  let color: string | undefined = view.getComputedStyle(body).backgroundColor;
  if (!isPainted(color)) {
    color = undefined;
    const minWidth = body.clientWidth * 0.9;
    let node: Element | null = body.firstElementChild;
    for (let depth = 0; node && depth < 4; depth += 1) {
      const bg = view.getComputedStyle(node).backgroundColor;
      if (isPainted(bg) && node.getBoundingClientRect().width >= minWidth) {
        color = bg;
        break;
      }
      node = node.children.length === 1 ? node.firstElementChild : null;
    }
  }
  const wrap = frame.parentElement;
  if (color) {
    doc.documentElement.style.backgroundColor = color;
    frame.style.backgroundColor = color;
    if (wrap) wrap.style.backgroundColor = color;
  } else {
    doc.documentElement.style.removeProperty('background-color');
    frame.style.removeProperty('background-color');
    wrap?.style.removeProperty('background-color');
  }
}

/**
 * Sandboxed HTML body that sizes itself to its content, like Gmail/Outlook.
 * `allow-same-origin` without `allow-scripts` lets the parent measure the document while
 * the message itself still cannot run any script or submit forms. Content wider than the
 * frame (fixed-width newsletters) is scaled down instead of scrolling sideways.
 */
function MailFrame({ title, srcDoc, dark }: { title: string; srcDoc: string; dark: boolean }) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState(240);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return undefined;
    let observer: ResizeObserver | null = null;

    const fit = (): void => {
      const doc = frame.contentDocument;
      if (!doc?.body || !doc.documentElement) return;
      const body = doc.body;
      body.style.removeProperty('zoom');
      const available = frame.clientWidth;
      const contentWidth = doc.documentElement.scrollWidth;
      if (available > 0 && contentWidth > available + 1) {
        body.style.setProperty('zoom', String(Math.max(0.4, available / contentWidth)));
      }
      // documentElement.scrollHeight never drops below the frame's own height, so it can
      // only grow. The body's rendered box shrinks too, and reflects the zoom applied above.
      const next = Math.ceil(body.getBoundingClientRect().height);
      if (next > 0) setHeight((prev) => (Math.abs(prev - next) > 1 ? next : prev));
      if (dark) {
        // Adapt first so the painted-background match below sees the dark equivalents.
        adaptToDark(doc);
        matchBackground(frame, doc);
      } else {
        matchBackground(frame, doc);
        // Run after the background is matched so text is judged against what is really painted.
        fixUnreadableText(doc);
      }
    };

    const onLoad = (): void => {
      fit();
      const doc = frame.contentDocument;
      observer?.disconnect();
      observer = new ResizeObserver(() => fit());
      observer.observe(frame);
      if (doc?.body) observer.observe(doc.body);
      // Images load after the document; re-measure as each one arrives.
      doc?.querySelectorAll('img').forEach((img) => {
        if (!img.complete) img.addEventListener('load', fit, { once: true });
      });
    };

    frame.addEventListener('load', onLoad);
    if (frame.contentDocument?.readyState === 'complete') onLoad();
    return () => {
      frame.removeEventListener('load', onLoad);
      observer?.disconnect();
    };
  }, [srcDoc, dark]);

  return (
    <iframe
      ref={frameRef}
      className="mail-frame"
      sandbox="allow-popups allow-same-origin"
      referrerPolicy="no-referrer"
      title={title}
      srcDoc={srcDoc}
      scrolling="no"
      style={{ height }}
    />
  );
}

/** localStorage can throw (private mode, blocked storage); trust then simply stays off. */
function trustStorage(): KeyValueStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function auditClass(thread: MailThreadSummary): 'safe' | 'warn' | 'danger' {
  if (thread.phishingVerdict === 'PHISHING') return 'danger';
  if (thread.phishingVerdict === 'SUSPICIOUS' || thread.highestPhishingRiskScore >= 45) return 'warn';
  return 'safe';
}

export default function ThreadView({
  thread,
  loading,
  error,
  category,
  onBack,
  onPrev,
  onNext,
  onPatch,
  onArchive,
  onDelete,
  onSnooze,
  onCategory,
  onReplySend,
  onReplyDraft,
  draft,
  onDraftSend,
  onDraftSave,
  onDraftDiscard,
  onReplyAll,
  onForward,
  onMessageAction,
  replyToLabel,
  notify,
  onChromeHiddenChange,
  chromeEpoch,
  onAskQuanty,
}: ThreadViewProps) {
  const [replyBody, setReplyBody] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [draftBusy, setDraftBusy] = useState<'send' | 'save' | 'discard' | null>(null);
  const [draftSaved, setDraftSaved] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [auditExpanded, setAuditExpanded] = useState(false);
  const [replyFocused, setReplyFocused] = useState(false);
  const [imagesAllowedFor, setImagesAllowedFor] = useState<Set<string>>(() => new Set());
  // Senders the reader chose to always show images for. Loaded after mount (localStorage is
  // client-only) and scoped to the signed-in owner.
  const [trustedSenders, setTrustedSenders] = useState<ReadonlySet<string>>(() => new Set());
  const ownerId = getOwnerId();
  const selfEmail = getStoredUser()?.email ?? '';
  // The reader follows the app theme: dark unless the light theme is chosen explicitly.
  const [darkReader, setDarkReader] = useState(true);
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const root = document.documentElement;
    const sync = (): void => setDarkReader(isDarkThemeAttribute(root.getAttribute('data-theme')));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  const [expansion, setExpansion] = useState<ExpansionState>(EMPTY_EXPANSION);
  const [detailsOpen, setDetailsOpen] = useState<Set<string>>(() => new Set());
  const [quotedShown, setQuotedShown] = useState<Set<string>>(() => new Set());
  const [downloading, setDownloading] = useState<Set<string>>(() => new Set());
  const [calendarRequest, setCalendarRequest] = useState<{
    event: DetectedEventLike;
    resolve: (saved: boolean) => void;
  } | null>(null);
  const readerId = useId();
  const replyRef = useRef<HTMLTextAreaElement | null>(null);
  const readerScrollRef = useRef<HTMLDivElement | null>(null);
  const threadId = thread?.threadId ?? null;
  const lastSender = thread?.messages?.[thread.messages.length - 1]?.from?.address;
  const smartRepliesOff = isSystemSender(lastSender);

  // Scope print styles to the reading pane only while this print job runs,
  // so other print layouts (calendar) are unaffected.
  const printThread = () => {
    if (typeof window === 'undefined') return;
    // Collapsed messages render no body, so open them all and give their frames a moment to load.
    if (messages.some((message) => !expansionView.expanded.has(message.id))) {
      setExpansion(expandAll(expansionView, messages));
      window.setTimeout(printNow, 400);
      return;
    }
    printNow();
  };

  const printNow = () => {
    const body = document.body;
    const cleanup = () => {
      body.classList.remove('qm-print-thread');
      window.removeEventListener('afterprint', cleanup);
    };
    body.classList.add('qm-print-thread');
    window.addEventListener('afterprint', cleanup);
    window.print();
  };

  useEffect(() => {
    setReplyBody('');
    setSuggestions([]);
    setSnoozeOpen(false);
    setMoreOpen(false);
    setAuditExpanded(false);
    setReplyFocused(false);
    setImagesAllowedFor(new Set());
    setDetailsOpen(new Set());
    setQuotedShown(new Set());
    setDownloading(new Set());
  }, [threadId]);

  useMailScrollChrome(
    'reader', readerScrollRef, threadId,
    loading || !!error || replyFocused || snoozeOpen || moreOpen,
    onChromeHiddenChange,
    undefined,
    chromeEpoch,
  );

  useEffect(() => {
    if (!moreOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMoreOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [moreOpen]);

  useEffect(() => {
    setDraftBody(draft?.body ?? '');
    setDraftBusy(null);
    setDraftSaved(false);
  }, [draft?.draftId]);

  const allowImages = useCallback((messageId: string) => {
    setImagesAllowedFor((prev) => new Set(prev).add(messageId));
  }, []);

  useEffect(() => {
    const storage = trustStorage();
    setTrustedSenders(storage ? loadTrustedSenders(storage, ownerId) : new Set());
  }, [ownerId]);

  const trustSender = useCallback(
    (address: string, messageId: string) => {
      const storage = trustStorage();
      if (!storage) {
        notify('Could not save this preference in your browser.', 'error');
        return;
      }
      const next = addTrustedSender(storage, ownerId, address);
      if (!isTrustedSender(next, address)) {
        notify('Could not save this preference in your browser.', 'error');
        return;
      }
      setTrustedSenders(next);
      setImagesAllowedFor((prev) => new Set(prev).add(messageId));
    },
    [ownerId, notify],
  );

  const untrustSender = useCallback(
    (address: string) => {
      const storage = trustStorage();
      if (!storage) return;
      const next = removeTrustedSender(storage, ownerId, address);
      if (isTrustedSender(next, address)) {
        notify('Could not save this preference in your browser.', 'error');
        return;
      }
      setTrustedSenders(next);
      // Messages already opened under the old setting go back to blocked.
      setImagesAllowedFor(new Set());
    },
    [ownerId, notify],
  );

  useEffect(() => {
    if (!threadId || smartRepliesOff) {
      setSuggestionsLoading(false);
      return;
    }
    let cancelled = false;
    setSuggestionsLoading(true);
    aiReplySuggestions({ threadId })
      .then((items) => {
        if (!cancelled) setSuggestions(items.slice(0, 3));
      })
      .catch(() => {
        if (!cancelled) setSuggestions([]);
      })
      .finally(() => {
        if (!cancelled) setSuggestionsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, smartRepliesOff]);

  const messages = thread?.messages ?? [];

  // Latest and unread messages open by default; the reader's own toggles survive a refresh.
  const expansionView = useMemo(
    () => reconcileExpansion(expansion, threadId, messages),
    [expansion, threadId, messages],
  );
  useEffect(() => {
    if (expansionView !== expansion) setExpansion(expansionView);
  }, [expansion, expansionView]);

  const focusReply = useCallback(() => {
    const el = replyRef.current;
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.focus({ preventScroll: true });
  }, []);

  // The summary card waits on this promise; it resolves true only after Calendar stored the event.
  const requestAddToCalendar = useCallback(
    (event: DetectedEventLike) =>
      new Promise<boolean>((resolve) => {
        setCalendarRequest((current) => {
          current?.resolve(false);
          return { event, resolve };
        });
      }),
    [],
  );

  const closeCalendarDialog = useCallback(
    (result: AddToCalendarResult) => {
      setCalendarRequest((current) => {
        current?.resolve(result.saved);
        return null;
      });
      if (result.saved) notify(`${result.title ?? 'Event'} saved to Calendar.`, 'ok');
    },
    [notify],
  );

  // Switching threads or unmounting abandons an open review step without saving anything.
  useEffect(() => {
    return () => {
      setCalendarRequest((current) => {
        current?.resolve(false);
        return null;
      });
    };
  }, [threadId]);

  const submitReply = useCallback(
    async (mode: 'send' | 'draft') => {
      if (!thread || busy) return;
      const body = replyBody.trim();
      if (!body) {
        notify('Write a reply first.', 'error');
        replyRef.current?.focus();
        return;
      }
      setBusy(true);
      try {
        if (mode === 'send') await onReplySend(body);
        else await onReplyDraft(body);
        setReplyBody('');
      } finally {
        setBusy(false);
      }
    },
    [busy, notify, onReplyDraft, onReplySend, replyBody, thread],
  );

  const submitDraft = useCallback(
    async (mode: 'send' | 'save') => {
      if (!draft || draftBusy) return;
      const body = draftBody.trim();
      if (!body) {
        notify('Write a reply first.', 'error');
        return;
      }
      setDraftBusy(mode);
      try {
        if (mode === 'send') {
          if (onDraftSend) await onDraftSend(draft.draftId, body);
        } else if (onDraftSave) {
          await onDraftSave(draft.draftId, body);
          setDraftSaved(true);
        }
      } finally {
        setDraftBusy(null);
      }
    },
    [draft, draftBody, draftBusy, notify, onDraftSave, onDraftSend],
  );

  const discardDraft = useCallback(async () => {
    if (!draft || draftBusy || !onDraftDiscard) return;
    setDraftBusy('discard');
    try {
      await onDraftDiscard(draft.draftId);
    } finally {
      setDraftBusy(null);
    }
  }, [draft, draftBusy, onDraftDiscard]);

  const downloadAttachment = useCallback(
    (messageId: string, attachment: MailAttachment, key: string) => {
      if (attachment.contentBase64) {
        const anchor = document.createElement('a');
        anchor.href = `data:${safeDownloadType(attachment.contentType)};base64,${attachment.contentBase64}`;
        anchor.download = attachment.filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return;
      }
      if (messageId && attachment.id) {
        if (downloading.has(key)) return;
        setDownloading((prev) => new Set(prev).add(key));
        // Each attachment is fetched with the id of the message that carries it.
        void fetchAttachmentBlob(messageId, attachment)
          .then((fetched) => {
            // Re-wrap so the object URL never carries the sender's (possibly active) type.
            const blob = new Blob([fetched], { type: safeDownloadType(fetched.type || attachment.contentType) });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = attachment.filename || 'download';
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 4000);
          })
          .catch((cause) => notify(filesErrorMessage(cause), 'error'))
          .finally(() =>
            setDownloading((prev) => {
              const next = new Set(prev);
              next.delete(key);
              return next;
            }),
          );
        return;
      }
      notify('Attachment payload is not retained in thread metadata.', 'error');
    },
    [downloading, notify],
  );

  if (loading) {
    return (
      <section className="pane reader" aria-label="Reading pane">
        <div className="reader-head">
          <div className="reader-head-top">
            <button type="button" className="act reader-close" onClick={onBack} aria-label="Back to message list" title="Close (Esc)">
              <ArrowLeft size={16} className="icon-narrow" aria-hidden />
              <X size={16} className="icon-wide" aria-hidden />
            </button>
            <div className="reader-title-wrap">
              <div className="skeleton" style={{ height: 16, width: '55%', borderRadius: 4 }} />
              <div className="skeleton" style={{ height: 10, width: '35%', borderRadius: 4, marginTop: 6 }} />
            </div>
          </div>
        </div>
        <div ref={readerScrollRef} className="reader-scroll">
          <div className="skeleton" style={{ height: 64, borderRadius: 10, marginBottom: 16 }} />
          <div className="skeleton" style={{ height: 210, borderRadius: 12 }} />
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="pane reader" aria-label="Reading pane">
        <div className="reader-empty">
          <div className="reader-empty-mark">
            <ShieldAlert size={26} aria-hidden />
          </div>
          <h2>Thread unavailable</h2>
          <p>{error}</p>
          <button type="button" className="btn ghost" onClick={onBack}>
            Back to list
          </button>
        </div>
      </section>
    );
  }

  if (!thread) {
    return (
      <section className="pane reader" aria-label="Reading pane">
        <div className="reader-empty">
          <div className="reader-empty-mark">
            <QuantMailLogo size={42} />
          </div>
          <h2>Select a conversation</h2>
          <p>Choose an email from the list to read it, reply, or run Quanty AI.</p>
          <div className="reader-kbd">
            <span>
              <kbd>c</kbd> compose
            </span>
            <span>
              <kbd>r</kbd> reply
            </span>
            <span>
              <kbd>e</kbd> archive
            </span>
            <span>
              <kbd>#</kbd> delete
            </span>
            <span>
              <kbd>Ctrl</kbd>
              <kbd>K</kbd> palette
            </span>
          </div>
        </div>
      </section>
    );
  }

  const safety = auditClass(thread);
  const subject = thread.subject || '(no subject)';

  return (
    <section className="pane reader" aria-label="Reading pane">
      <div className="reader-head">
        <div className="reader-head-desktop">
        <div className="reader-head-top">
          <div className="reader-nav">
            <button type="button" className="act reader-close" onClick={onBack} aria-label="Back to message list" title="Close (Esc)">
              <ArrowLeft size={16} className="icon-narrow" aria-hidden />
              <X size={16} className="icon-wide" aria-hidden />
            </button>
            <button
              type="button"
              className="act reader-step"
              onClick={onPrev}
              disabled={!onPrev}
              aria-label="Previous conversation"
              title="Previous conversation (k)"
              aria-keyshortcuts="k"
            >
              <ChevronUp size={16} aria-hidden />
            </button>
            <button
              type="button"
              className="act reader-step"
              onClick={onNext}
              disabled={!onNext}
              aria-label="Next conversation"
              title="Next conversation (j)"
              aria-keyshortcuts="j"
            >
              <ChevronDown size={16} aria-hidden />
            </button>
          </div>
          <div className="reader-title-wrap">
            <h2 className="reader-title" title={subject}>
              {subject}
            </h2>
            <div className="reader-sub">
              <span>{thread.participants.join(', ') || thread.primarySender}</span>
              <span aria-hidden>-</span>
              <span>
                {thread.messageCount} {thread.messageCount === 1 ? 'message' : 'messages'}
              </span>
              {thread.flagged ? <span className="badge mox">flagged</span> : null}
              {thread.pinned ? <span className="badge">pinned</span> : null}
              {thread.importance === 'high' ? <span className="badge danger">high importance</span> : null}
            </div>
          </div>
        </div>

        <div className="actionbar">
          <button
            type="button"
            className="act"
            onClick={focusReply}
            title="Reply (r)"
            aria-keyshortcuts="r"
          >
            <Reply size={15} aria-hidden />
            <span className="label">Reply</span>
          </button>
          {onReplyAll ? (
            <button type="button" className="act" onClick={onReplyAll} title="Reply all">
              <ReplyAll size={15} aria-hidden />
              <span className="label">Reply all</span>
            </button>
          ) : null}
          {onForward ? (
            <button type="button" className="act" onClick={onForward} title="Forward">
              <Forward size={15} aria-hidden />
              <span className="label">Forward</span>
            </button>
          ) : null}
          {onAskQuanty ? (
            <button type="button" className="act act-quanty" onClick={onAskQuanty} title="Ask Quanty">
              <Sparkles size={15} aria-hidden />
              <span className="label">Ask Quanty</span>
            </button>
          ) : null}
          <button type="button" className="act" onClick={onArchive} title="Archive (e)" aria-keyshortcuts="e">
            <Archive size={15} aria-hidden />
            <span className="label">Archive</span>
          </button>
          <button
            type="button"
            className={`act mox${thread.flagged ? ' active' : ''}`}
            onClick={() => onPatch({ flagged: !thread.flagged }, thread.flagged ? 'Flag removed' : 'Thread flagged')}
            title="Flag"
          >
            <Flag size={15} aria-hidden />
            <span className="label">{thread.flagged ? 'Flagged' : 'Flag'}</span>
          </button>
          <button
            type="button"
            className={`act${thread.unread ? ' active' : ''}`}
            onClick={() => onPatch({ unread: !thread.unread }, thread.unread ? 'Marked read' : 'Marked unread')}
            title="Toggle unread"
          >
            {thread.unread ? <Mail size={15} aria-hidden /> : <MailOpen size={15} aria-hidden />}
            <span className="label">{thread.unread ? 'Unread' : 'Read'}</span>
          </button>
          <button
            type="button"
            className={`act${thread.pinned ? ' active' : ''}`}
            onClick={() => onPatch({ pinned: !thread.pinned }, thread.pinned ? 'Unpinned' : 'Pinned to top')}
            aria-pressed={Boolean(thread.pinned)}
            title={thread.pinned ? 'Unpin' : 'Pin'}
          >
            <Pin size={15} aria-hidden />
            <span className="label">{thread.pinned ? 'Unpin' : 'Pin'}</span>
          </button>
          <button
            type="button"
            className="act"
            onClick={printThread}
            title="Print"
            aria-label="Print conversation"
          >
            <Printer size={15} aria-hidden />
            <span className="label">Print</span>
          </button>
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className={`act${snoozeOpen ? ' active' : ''}`}
              onClick={() => setSnoozeOpen((open) => !open)}
              title="Snooze"
            >
              <Clock3 size={15} aria-hidden />
              <span className="label">Snooze</span>
              <ChevronDown size={12} aria-hidden />
            </button>
            {snoozeOpen ? (
              <div className="account-list" style={{ position: 'absolute', top: 34, left: 0, width: 176, zIndex: 20 }}>
                {[
                  { label: 'Later today (+1h)', minutes: 60 },
                  { label: 'Tomorrow 9AM', minutes: -1 },
                  { label: 'Next week', minutes: 60 * 24 * 7 },
                ].map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    className="account-option"
                    onClick={() => {
                      onSnooze(option.minutes);
                      setSnoozeOpen(false);
                    }}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <button type="button" className="act danger" onClick={onDelete} title="Delete (#)" aria-keyshortcuts="#">
            <Trash2 size={15} aria-hidden />
            <span className="label">Delete</span>
          </button>
          <span className="act-spacer" />
          <div className="act-select-wrap">
            <select
              className="act-select"
              value={category || thread.category}
              aria-label="Train Smart Inbox category"
              onChange={(event) => onCategory(event.target.value as MailCategory)}
              title="Train Smart Inbox category"
            >
              {MAIL_CATEGORIES.map((item) => (
                <option key={item} value={item}>
                  {item.charAt(0) + item.slice(1).toLowerCase()}
                </option>
              ))}
            </select>
          </div>
        </div>
        </div>

        <div className="reader-mobile-bar">
          <button
            type="button"
            className="reader-mobile-btn"
            onClick={onBack}
            aria-label="Back to message list"
            title="Back"
          >
            <ArrowLeft size={18} aria-hidden />
          </button>
          <span className="reader-mobile-spacer" />
          <button
            type="button"
            className="reader-mobile-btn"
            onClick={onArchive}
            aria-label="Archive"
            title="Archive (e)"
          >
            <Archive size={18} aria-hidden />
          </button>
          <button
            type="button"
            className="reader-mobile-btn danger"
            onClick={onDelete}
            aria-label="Delete"
            title="Delete (#)"
          >
            <Trash2 size={18} aria-hidden />
          </button>
          <button
            type="button"
            className="reader-mobile-btn"
            onClick={() => onPatch({ unread: !thread.unread }, thread.unread ? 'Marked read' : 'Marked unread')}
            aria-label={thread.unread ? 'Mark as read' : 'Mark as unread'}
            title={thread.unread ? 'Mark read' : 'Mark unread'}
          >
            {thread.unread ? <Mail size={18} aria-hidden /> : <MailOpen size={18} aria-hidden />}
          </button>
          {onAskQuanty ? (
            <button
              type="button"
              className="reader-mobile-btn quanty"
              onClick={onAskQuanty}
              aria-label="Ask Quanty"
              title="Ask Quanty"
            >
              <Sparkles size={18} aria-hidden />
            </button>
          ) : null}
          <button
            type="button"
            className="reader-mobile-btn"
            onClick={() => setMoreOpen(true)}
            aria-expanded={moreOpen}
            aria-label="More conversation actions"
            title="More actions"
          >
            <MoreHorizontal size={18} aria-hidden />
          </button>
        </div>
      </div>

      <div ref={readerScrollRef} className="reader-scroll">
        <header className="reader-mobile-subject">
          <div className="reader-mobile-title-row">
            <h1 className="reader-mobile-title">{subject}</h1>
            <button
              type="button"
              className={`reader-star${thread.flagged ? ' is-on' : ''}`}
              aria-pressed={thread.flagged}
              aria-label={thread.flagged ? 'Remove star' : 'Star conversation'}
              title={thread.flagged ? 'Remove star' : 'Star conversation'}
              onClick={() => onPatch({ flagged: !thread.flagged }, thread.flagged ? 'Flag removed' : 'Thread flagged')}
            >
              <Star size={20} aria-hidden fill={thread.flagged ? 'currentColor' : 'none'} />
            </button>
          </div>
          <div className="reader-folder-chip-row">
            <span className="reader-folder-chip">{folderLabel(thread.folder)}</span>
          </div>
          <div className="reader-sub">
            <span>{thread.participants.join(', ') || thread.primarySender}</span>
            <span aria-hidden>-</span>
            <span>
              {thread.messageCount} {thread.messageCount === 1 ? 'message' : 'messages'}
            </span>
            {thread.flagged ? <span className="badge mox">flagged</span> : null}
            {thread.pinned ? <span className="badge">pinned</span> : null}
            {thread.importance === 'high' ? <span className="badge danger">high importance</span> : null}
          </div>
        </header>

        {safety === 'safe' ? (
          <div className="audit-pill-wrap">
            <button
              type="button"
              className="audit-pill safe"
              aria-expanded={auditExpanded}
              onClick={() => setAuditExpanded((v) => !v)}
            >
              <span className="audit-icon">
                <ShieldCheck size={15} aria-hidden />
              </span>
              <span className="audit-pill-text">Verified safe</span>
              <span className="audit-pill-score">Risk {thread.highestPhishingRiskScore}</span>
              <ChevronDown size={14} aria-hidden className={`audit-chevron${auditExpanded ? ' is-open' : ''}`} />
            </button>
            {auditExpanded ? (
              <div className="audit-pill-detail">
                No spoofing, lookalike domain, or credential-harvest signals detected in this thread.
              </div>
            ) : null}
          </div>
        ) : (
          <div className={`audit ${safety}`}>
            <span className="audit-icon">
              <ShieldAlert size={17} aria-hidden />
            </span>
            <div className="audit-body">
              <div className="audit-title">
                Security audit
                <span className={`badge ${safety === 'warn' ? 'warn' : 'danger'}`}>
                  {thread.phishingVerdict.toLowerCase()}
                </span>
              </div>
              <div className="audit-desc">
                Sender authentication or link reputation needs attention. Inspect links before acting.
              </div>
            </div>
            <span className="audit-score">risk {thread.highestPhishingRiskScore}</span>
          </div>
        )}

        <div style={{ marginBottom: 14 }}>
          <ThreadSummaryCard
            threadId={thread.threadId}
            onAskQuanty={onAskQuanty}
            onAddToCalendar={requestAddToCalendar}
          />
        </div>

        {messages.length > 2 ? (
          <div className="msg-toolbar" role="group" aria-label="Message list controls">
            <span className="msg-toolbar-count">{messages.length} messages</span>
            <span className="act-spacer" />
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setExpansion(expandAll(expansionView, messages))}
              disabled={messages.every((message) => expansionView.expanded.has(message.id))}
            >
              <ChevronsUpDown size={13} aria-hidden />
              Expand all
            </button>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setExpansion(collapseOlder(expansionView, messages))}
              disabled={messages.every(
                (message, index) => expansionView.expanded.has(message.id) === (index === messages.length - 1),
              )}
            >
              <ChevronsDownUp size={13} aria-hidden />
              Collapse older
            </button>
          </div>
        ) : null}

        <div className="msg-list">
          {messages.map((message, index) => {
            const isLatest = index === messages.length - 1;
            const open = expansionView.expanded.has(message.id);
            const detailsShown = detailsOpen.has(message.id);
            const autoImages =
              isTrustedSender(trustedSenders, message.from.address) &&
              canAutoLoadImages(thread?.phishingVerdict, thread?.highestPhishingRiskScore);
            const imagesAllowed = autoImages || imagesAllowedFor.has(message.id);
            // Offered only for a plain address, and never on conversations the audit flags.
            const canTrustSender =
              normalizeSenderAddress(message.from.address) !== null &&
              !isTrustedSender(trustedSenders, message.from.address) &&
              canAutoLoadImages(thread?.phishingVerdict, thread?.highestPhishingRiskScore);
            const quotedOpen = quotedShown.has(message.id);
            const rendered = open ? bodyFor(message, imagesAllowed, quotedOpen, darkReader) : null;
            const messageAttachments = message.attachments ?? [];
            const attachmentCount = messageAttachments.length;
            const senderName = message.from.name?.trim() || '';
            const senderLabel = senderName || message.from.address;
            const showAddress = Boolean(senderName) && senderName.toLowerCase() !== message.from.address.toLowerCase();
            const panelId = `${readerId}-msg-${message.id}`;
            const toLine = recipientSummary(message.to, selfEmail);
            const ccList = message.cc ?? [];
            const routes = messageActionRoutes(isLatest, {
              hasMessageAction: Boolean(onMessageAction),
              hasReplyAll: Boolean(onReplyAll),
              hasForward: Boolean(onForward),
            });
            return (
              <article
                key={message.id}
                className={`msg ${open ? 'is-open' : 'is-collapsed'}${message.unread ? ' is-unread' : ''}`}
                aria-label={`Message from ${senderLabel}`}
              >
                <div className="msg-head">
                  <button
                    type="button"
                    className="msg-toggle"
                    aria-expanded={open}
                    aria-controls={panelId}
                    title={open ? 'Collapse message' : 'Expand message'}
                    onClick={() => setExpansion(toggleMessage(expansionView, message.id))}
                  >
                    <span className={`msg-avatar tone-${avatarTone(senderLabel)}`} aria-hidden>
                      {avatarInitials(senderLabel)}
                    </span>
                    <span className="msg-ident">
                      <span className="msg-from">
                        {senderLabel}
                        {message.unread ? <span className="badge">unread</span> : null}
                        {message.phishing.verdict !== 'SAFE' ? (
                          <span className="badge warn">{message.phishing.verdict.toLowerCase()}</span>
                        ) : null}
                        {attachmentCount > 0 ? (
                          <span className="badge neutral" aria-label={`${attachmentCount} attachment${attachmentCount === 1 ? '' : 's'}`}>
                            <Paperclip size={10} aria-hidden />
                            {attachmentCount}
                          </span>
                        ) : null}
                      </span>
                      {open ? (
                        showAddress ? <span className="msg-addr">{message.from.address}</span> : null
                      ) : (
                        <span className="msg-snippet">{messageSnippet(message) || '(empty message body)'}</span>
                      )}
                    </span>
                    <span className="msg-date">{formatStamp(message.date)}</span>
                    <ChevronDown size={14} aria-hidden className={`msg-chevron${open ? ' is-open' : ''}`} />
                  </button>
                  {open && routes.reply ? (
                    <button
                      type="button"
                      className="msg-head-reply"
                      aria-label={`Reply to ${senderLabel}`}
                      title="Reply"
                      onClick={() => (routes.reply === 'inline' ? focusReply() : onMessageAction?.('reply', message.id))}
                    >
                      <Reply size={16} aria-hidden />
                    </button>
                  ) : null}
                  {open ? (
                    <button
                      type="button"
                      className="msg-head-more"
                      aria-label="More actions"
                      title="More actions"
                      onClick={() => setMoreOpen(true)}
                    >
                      <MoreHorizontal size={16} aria-hidden />
                    </button>
                  ) : null}
                </div>
                {open && rendered ? (
                  <div id={panelId} className="msg-panel">
                    <div className="msg-meta">
                      <span className="msg-to">{toLine ? `to ${toLine}` : 'to undisclosed recipients'}</span>
                      <button
                        type="button"
                        className="msg-details-toggle"
                        aria-label={detailsShown ? 'Hide details' : 'Show details'}
                        aria-expanded={detailsShown}
                        aria-controls={`${panelId}-details`}
                        onClick={() =>
                          setDetailsOpen((prev) => {
                            const next = new Set(prev);
                            if (next.has(message.id)) next.delete(message.id);
                            else next.add(message.id);
                            return next;
                          })
                        }
                      >
                        <span className="msg-details-label">{detailsShown ? 'Hide details' : 'Details'}</span>
                        <ChevronDown size={14} aria-hidden className={`msg-details-chevron${detailsShown ? ' is-open' : ''}`} />
                      </button>
                    </div>
                    {detailsShown ? (
                      <dl id={`${panelId}-details`} className="msg-details">
                        <dt>From</dt>
                        <dd>{formatAddress(message.from)}</dd>
                        <dt>To</dt>
                        <dd>{(message.to ?? []).map(formatAddress).join(', ') || 'Undisclosed recipients'}</dd>
                        {ccList.length > 0 ? (
                          <>
                            <dt>Cc</dt>
                            <dd>{ccList.map(formatAddress).join(', ')}</dd>
                          </>
                        ) : null}
                        <dt>Date</dt>
                        <dd>{formatFullStamp(message.date)}</dd>
                      </dl>
                    ) : null}
                    {rendered.mode === 'html' ? (
                      <>
                        {!imagesAllowed && rendered.blockedImages > 0 ? (
                          <div
                            className="msg-images-blocked"
                            role="status"
                            style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, margin: '6px 0', fontSize: 12, color: 'var(--text)', overflowWrap: 'anywhere' }}
                          >
                            <ShieldCheck size={12} aria-hidden />
                            <span>
                              QuantMail blocked {rendered.blockedImages} remote{' '}
                              {rendered.blockedImages === 1 ? 'image' : 'images'} to protect your privacy.
                            </span>
                            <button type="button" className="btn ghost sm" onClick={() => allowImages(message.id)}>
                              Show images
                            </button>
                            {canTrustSender ? (
                              <button
                                type="button"
                                className="btn ghost sm"
                                onClick={() => trustSender(message.from.address, message.id)}
                              >
                                Always show from {message.from.address}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                        {autoImages ? (
                          <div
                            className="msg-images-trusted"
                            style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, margin: '6px 0', fontSize: 12, color: 'var(--text)', overflowWrap: 'anywhere' }}
                          >
                            <ShieldCheck size={12} aria-hidden />
                            <span>Images are shown automatically for {message.from.address}.</span>
                            <button type="button" className="btn ghost sm" onClick={() => untrustSender(message.from.address)}>
                              Stop always showing
                            </button>
                          </div>
                        ) : null}
                        <div className={`msg-body-html frame-wrap${darkReader ? ' is-dark' : ''}`}>
                          <MailFrame title={`Message body from ${message.from.address}`} srcDoc={rendered.content} dark={darkReader} />
                        </div>
                      </>
                    ) : (
                      <div className="msg-body">{rendered.content}</div>
                    )}
                    {rendered.hasQuoted ? (
                      <button
                        type="button"
                        className="msg-quoted-toggle"
                        aria-expanded={quotedOpen}
                        aria-label={quotedOpen ? 'Hide quoted text' : 'Show quoted text'}
                        title={quotedOpen ? 'Hide quoted text' : 'Show quoted text'}
                        onClick={() =>
                          setQuotedShown((prev) => {
                            const next = new Set(prev);
                            if (next.has(message.id)) next.delete(message.id);
                            else next.add(message.id);
                            return next;
                          })
                        }
                      >
                        <MoreHorizontal size={16} aria-hidden />
                        <span className="msg-quoted-label">{quotedOpen ? 'Hide quoted text' : 'Show quoted text'}</span>
                      </button>
                    ) : null}
                    {attachmentCount > 0 ? (
                      <div className="attachments msg-attachments" role="group" aria-label={`Attachments in the message from ${senderLabel}`}>
                        <div className="attachments-head">
                          <Paperclip size={12} aria-hidden />
                          Attachments ({attachmentCount})
                        </div>
                        {messageAttachments.map((attachment, attachmentIndex) => {
                          const key = attachmentKey(message.id, attachment.id, attachmentIndex);
                          const downloadingNow = downloading.has(key);
                          return (
                            <div key={key} className="attachment-row">
                              <span className="attachment-icon">
                                <FileText size={14} aria-hidden />
                              </span>
                              <div className="attachment-meta">
                                <div className="attachment-name" title={attachment.filename}>
                                  {attachment.filename}
                                </div>
                                <div className="attachment-size">
                                  {attachment.contentType} - {formatBytes(attachment.sizeBytes)}
                                </div>
                              </div>
                              <button
                                type="button"
                                className="attachment-dl"
                                onClick={() => downloadAttachment(message.id, attachment, key)}
                                disabled={downloadingNow}
                                aria-busy={downloadingNow}
                                aria-label={`Download ${attachment.filename}`}
                                title={`Download ${attachment.filename}`}
                              >
                                {downloadingNow ? <span className="spinner" aria-hidden /> : <Download size={12} aria-hidden />}
                                {downloadingNow ? 'Downloading' : 'Download'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                    {routes.reply || routes.replyAll || routes.forward ? (
                      <div className="msg-actions" role="group" aria-label={`Actions for the message from ${senderLabel}`}>
                        {routes.reply ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            aria-label={`Reply to ${senderLabel} below the message`}
                            onClick={() => (routes.reply === 'inline' ? focusReply() : onMessageAction?.('reply', message.id))}
                          >
                            <Reply size={13} aria-hidden />
                            Reply
                          </button>
                        ) : null}
                        {routes.replyAll ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            aria-label={`Reply all to the message from ${senderLabel}`}
                            onClick={() => (routes.replyAll === 'message' ? onMessageAction?.('replyAll', message.id) : onReplyAll?.())}
                          >
                            <ReplyAll size={13} aria-hidden />
                            Reply all
                          </button>
                        ) : null}
                        {routes.forward ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            aria-label={`Forward the message from ${senderLabel}`}
                            onClick={() => (routes.forward === 'message' ? onMessageAction?.('forward', message.id) : onForward?.())}
                          >
                            <Forward size={13} aria-hidden />
                            Forward
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>

        {draft ? (
          <div className="reply inline-draft" aria-label="Draft reply">
            <div className="reply-head">
              <FileText size={14} aria-hidden />
              Draft
              <span className="inline-draft-to">
                to {(draft.to.length > 0 ? draft.to : ['recipients']).join(', ')}
              </span>
              <span className="act-spacer" />
              <button
                type="button"
                className="inline-draft-trash"
                onClick={() => void discardDraft()}
                disabled={draftBusy !== null}
                aria-label="Discard draft"
                title="Discard draft"
              >
                {draftBusy === 'discard' ? <span className="spinner" aria-hidden /> : <Trash2 size={14} aria-hidden />}
              </button>
            </div>
            <div className="reply-body">
              <textarea
                value={draftBody}
                onChange={(event) => {
                  setDraftBody(event.target.value);
                  setDraftSaved(false);
                }}
                placeholder="Draft reply. Ctrl+Enter sends."
                aria-label="Draft body"
                onFocus={() => setReplyFocused(true)}
                onBlur={() => setReplyFocused(false)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault();
                    void submitDraft('send');
                  }
                }}
              />
              <div className="reply-actions">
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => void submitDraft('send')}
                  disabled={draftBusy !== null || draftBody.trim().length === 0}
                >
                  {draftBusy === 'send' ? <span className="spinner" aria-hidden /> : <Send size={13} aria-hidden />}
                  Send
                </button>
                {onDraftSave ? (
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => void submitDraft('save')}
                    disabled={draftBusy !== null || draftBody.trim().length === 0}
                  >
                    {draftBusy === 'save' ? <span className="spinner" aria-hidden /> : null}
                    Save
                  </button>
                ) : null}
                <span className="act-spacer" />
                {draftSaved ? <span className="inline-draft-status">Saved</span> : null}
              </div>
            </div>
          </div>
        ) : null}

        <div className="reply">
          <div className="reply-head">
            <Reply size={14} aria-hidden />
            Reply to {replyToLabel || thread.primarySender.split('<')[0]?.trim() || 'sender'}
          </div>
          {smartRepliesOff ? null : (
          <div className="reply-chips">
            {suggestionsLoading && suggestions.length === 0 ? (
              <span className="chip ghost">Loading suggested replies...</span>
            ) : null}
            {suggestions.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                className="chip"
                aria-label={`Use suggested reply: ${suggestion}`}
                onClick={() => {
                  setReplyBody(suggestion);
                  replyRef.current?.focus();
                }}
              >
                <Reply size={11} aria-hidden />
                <span>{suggestion}</span>
              </button>
            ))}
            {!suggestionsLoading && suggestions.length === 0
              ? QUICK_REPLIES.map((quick) => (
                  <button
                    key={quick}
                    type="button"
                    className="chip quick-reply"
                    onClick={() => {
                      setReplyBody(quick);
                      replyRef.current?.focus();
                    }}
                  >
                    <Reply size={11} aria-hidden />
                    <span>{quick}</span>
                  </button>
                ))
              : null}
            {!suggestionsLoading && suggestions.length === 0 ? (
              <button
                type="button"
                className="chip ghost"
                onClick={() => {
                  aiReplySuggestions({ threadId: thread.threadId })
                    .then((items) => setSuggestions(items.slice(0, 3)))
                    .catch((cause: unknown) =>
                      notify(cause instanceof Error ? cause.message : 'Suggestions failed', 'error'),
                    );
                }}
              >
                <Reply size={11} aria-hidden />
                <span>Suggest replies</span>
              </button>
            ) : null}
          </div>
          )}
          <div className="reply-body">
            <textarea
              id="inline-reply"
              ref={replyRef}
              value={replyBody}
              onChange={(event) => setReplyBody(event.target.value)}
              placeholder="Reply in plain text. Ctrl+Enter sends."
              aria-label="Reply body"
              onFocus={() => setReplyFocused(true)}
              onBlur={() => setReplyFocused(false)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void submitReply('send');
                }
              }}
            />
            <div className="reply-actions">
              <button
                type="button"
                className="btn primary sm"
                onClick={() => void submitReply('send')}
                disabled={busy || replyBody.trim().length === 0}
              >
                {busy ? <span className="spinner" aria-hidden /> : <Send size={13} aria-hidden />}
                Send reply
              </button>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => void submitReply('draft')}
                disabled={busy || replyBody.trim().length === 0}
              >
                Save draft
              </button>
              <span className="act-spacer" />
              {replyBody.length > 0 ? (
                <button type="button" className="btn ghost sm" onClick={() => setReplyBody('')}>
                  <X size={12} aria-hidden />
                  Discard
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {replyFocused ? null : (
        <div className="reader-dock" role="group" aria-label="Reply to this conversation">
          <button type="button" className="reader-dock-btn" onClick={focusReply}>
            <Reply size={18} aria-hidden />
            <span>Reply</span>
          </button>
          {onForward ? (
            <button type="button" className="reader-dock-btn" onClick={onForward}>
              <Forward size={18} aria-hidden />
              <span>Forward</span>
            </button>
          ) : null}
          {onReplyAll ? (
            <button type="button" className="reader-dock-icon" onClick={onReplyAll} aria-label="Reply all" title="Reply all">
              <ReplyAll size={18} aria-hidden />
            </button>
          ) : null}
        </div>
      )}

      {moreOpen ? (
        <>
          <div className="reader-more-scrim" onClick={() => setMoreOpen(false)} aria-hidden="true" />
          <div className="reader-more-sheet" role="dialog" aria-label="More conversation actions">
            <div className="reader-more-handle" aria-hidden="true" />
            <div className="reader-more-head">
              <h3>Conversation actions</h3>
              <button
                type="button"
                className="reader-more-close"
                onClick={() => setMoreOpen(false)}
                aria-label="Close more actions"
              >
                <X size={18} aria-hidden />
              </button>
            </div>
            <div className="reader-more-grid">
              <button
                type="button"
                className="reader-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  focusReply();
                }}
              >
                <Reply size={17} aria-hidden />
                <span>Reply</span>
              </button>
              {onReplyAll ? (
                <button
                  type="button"
                  className="reader-more-item"
                  onClick={() => {
                    setMoreOpen(false);
                    onReplyAll();
                  }}
                >
                  <ReplyAll size={17} aria-hidden />
                  <span>Reply all</span>
                </button>
              ) : null}
              {onForward ? (
                <button
                  type="button"
                  className="reader-more-item"
                  onClick={() => {
                    setMoreOpen(false);
                    onForward();
                  }}
                >
                  <Forward size={17} aria-hidden />
                  <span>Forward</span>
                </button>
              ) : null}
              <button
                type="button"
                className={`reader-more-item${thread.flagged ? ' active' : ''}`}
                onClick={() => {
                  setMoreOpen(false);
                  onPatch({ flagged: !thread.flagged }, thread.flagged ? 'Flag removed' : 'Thread flagged');
                }}
              >
                <Flag size={17} aria-hidden />
                <span>{thread.flagged ? 'Remove flag' : 'Flag'}</span>
              </button>
              <button
                type="button"
                className={`reader-more-item${thread.pinned ? ' active' : ''}`}
                onClick={() => {
                  setMoreOpen(false);
                  onPatch({ pinned: !thread.pinned }, thread.pinned ? 'Unpinned' : 'Pinned to top');
                }}
              >
                <Pin size={17} aria-hidden />
                <span>{thread.pinned ? 'Unpin' : 'Pin'}</span>
              </button>
              <button
                type="button"
                className="reader-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  printThread();
                }}
              >
                <Printer size={17} aria-hidden />
                <span>Print</span>
              </button>
            </div>
            <div className="reader-more-section">
              <span className="reader-more-label">Snooze</span>
              <div className="reader-more-snooze">
                {[
                  { label: 'Later today (+1h)', minutes: 60 },
                  { label: 'Tomorrow 9AM', minutes: -1 },
                  { label: 'Next week', minutes: 60 * 24 * 7 },
                ].map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    className="reader-more-chip"
                    onClick={() => {
                      setMoreOpen(false);
                      onSnooze(option.minutes);
                    }}
                  >
                    <Clock3 size={14} aria-hidden />
                    <span>{option.label}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="reader-more-section">
              <label className="reader-more-label" htmlFor="reader-more-category">
                Smart Inbox category
              </label>
              <select
                id="reader-more-category"
                className="reader-more-select"
                value={category || thread.category}
                aria-label="Train Smart Inbox category"
                onChange={(event) => {
                  onCategory(event.target.value as MailCategory);
                  setMoreOpen(false);
                }}
              >
                {MAIL_CATEGORIES.map((item) => (
                  <option key={item} value={item}>
                    {item.charAt(0) + item.slice(1).toLowerCase()}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" className="reader-more-done" onClick={() => setMoreOpen(false)}>
              Close
            </button>
          </div>
        </>
      ) : null}

      {calendarRequest ? (
        <AddToCalendarDialog
          key={`${calendarRequest.event.title}|${calendarRequest.event.startDate ?? ''}`}
          event={calendarRequest.event}
          threadSubject={subject}
          onClose={closeCalendarDialog}
        />
      ) : null}
    </section>
  );
}
