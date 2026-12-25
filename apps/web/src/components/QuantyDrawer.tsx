'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowUp,
  Calendar,
  CalendarDays,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  Mail,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Square,
  Users,
  X,
} from 'lucide-react';
import { getSessionToken } from '@/lib/api';
import {
  chatWithQuanty,
  draftToAddresses,
  type QuantyChatDraft,
  type QuantyIntent,
} from '@/lib/api-ai';
import { callMcpTool } from '@/lib/api-mcp';
import type { SuiteModule, SuiteTarget } from '@/lib/app-shell';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import type { ComposePrefill } from './ComposeModal';
import { CleanupCard } from './quanty/CleanupCard';
import { MeetingCard } from './quanty/MeetingCard';
import { ReplyFileCard } from './quanty/ReplyFileCard';
import { parseQuantyMarkdown, quantyPlainText, type QuantyBlock, type QuantyInline } from './quanty/markdown';
import { useQuantyActions } from './quanty/useQuantyActions';
import {
  contextChanged,
  focusToRestore,
  liveApprovalId,
  nextQuantyTurnId,
  panelMode,
  quantySessionKey,
  quantySessions,
  releaseQuantySession,
  requestMessages,
  retryBase,
  staleReviewCards,
  type QuantyChatTurn,
} from './quanty/session';
import { draftIdOf, SETTINGS, SHORTCUTS, sourceDestination } from './quanty/workspace';
import {
  deriveMcpStatus,
  dragHeight,
  effectiveSnap,
  handleKeyTarget,
  handleLabel,
  handleValueText,
  releaseVelocity,
  resolveRelease,
  sheetFrame,
  sheetHeight,
  snapAfterTurns,
  TAP_SLOP_PX,
  withRelease,
  type DragSample,
  type OpenSnap,
} from './quanty/sheet';
import { useMcpProbe, useSheetMode, useSheetViewport } from './quanty/use-sheet';
import { QuantyMark } from './shell/icons';
import type { NotifyKind } from './ThreadView';

type ChatTurn = QuantyChatTurn;

export interface QuantyDrawerProps {
  isOpen: boolean;
  /**
   * `overlay` (default): modal dialog with scrim and focus trap.
   * `dock`: non-modal panel inside a shell-owned rail; no scrim, no focus trap, no outside-click close.
   */
  placement?: 'overlay' | 'dock';
  onClose: () => void;
  module?: SuiteModule;
  activeThread?: { threadId: string; subject: string } | null;
  accountId?: string;
  onOpenReply: (threadId: string, body: string, attachments: NonNullable<ComposePrefill['attachments']>) => void;
  onOpenSettings: (page: (typeof SETTINGS)[number][0]) => void;
  onApplySearch: (query: string) => void;
  onOpenCompose: (prefill: ComposePrefill) => void;
  onNavigateModule: (module: SuiteModule, target?: SuiteTarget) => void;
  /** Jump to a specific mail folder (e.g. DRAFTS) after a Quanty MCP write. */
  onOpenFolder?: (folder: string) => void;
  /** Fired after a confirmed write so the suite refreshes counts and module data. */
  onWorkspaceChanged?: (scope: 'mail' | 'calendar' | 'people' | 'files') => void;
  onOpenMcpSettings: () => void;
  notify: (message: string, kind?: NotifyKind) => void;
}

/**
 * Renders a reply through the allowlisted markdown token tree in ./quanty/markdown.
 * Only React text nodes and fixed elements; no dangerouslySetInnerHTML, links are https/mailto only.
 */
function InlineNodes({ nodes }: { nodes: readonly QuantyInline[] }) {
  return (
    <>
      {nodes.map((node, i) => {
        switch (node.kind) {
          case 'text':
            return <span key={i}>{node.text}</span>;
          case 'code':
            return <code key={i} className="qm-chat-code">{node.text}</code>;
          case 'strong':
            return <strong key={i}><InlineNodes nodes={node.children} /></strong>;
          case 'em':
            return <em key={i}><InlineNodes nodes={node.children} /></em>;
          case 'link':
            return (
              <a key={i} href={node.href} target="_blank" rel="noopener noreferrer" title={node.href}>
                <InlineNodes nodes={node.children} />
              </a>
            );
        }
      })}
    </>
  );
}

function ReplyBody({ blocks }: { blocks: readonly QuantyBlock[] }) {
  return (
    <div className="qm-chat-prose">
      {blocks.map((block, idx) => {
        switch (block.kind) {
          case 'p':
            return <p key={idx}><InlineNodes nodes={block.children} /></p>;
          case 'h':
            return block.level === 3
              ? <h3 key={idx} className="qm-chat-heading"><InlineNodes nodes={block.children} /></h3>
              : <h4 key={idx} className="qm-chat-heading"><InlineNodes nodes={block.children} /></h4>;
          case 'ul':
            return (
              <ul key={idx}>
                {block.items.map((item, i) => <li key={i}><InlineNodes nodes={item} /></li>)}
              </ul>
            );
          case 'ol':
            return (
              <ol key={idx} start={block.start}>
                {block.items.map((item, i) => <li key={i}><InlineNodes nodes={item} /></li>)}
              </ol>
            );
          case 'hr':
            return <hr key={idx} className="qm-chat-rule" />;
          case 'pre':
            return <pre key={idx} className="qm-chat-pre">{block.text}</pre>;
        }
      })}
    </div>
  );
}

/** One assistant reply: rendered markdown plus a Copy action for the plain text. */
function AssistantReply({
  text, copied, onCopy,
}: { text: string; copied: boolean; onCopy: (plain: string) => void }) {
  const blocks = useMemo(() => parseQuantyMarkdown(text), [text]);
  const plain = useMemo(() => quantyPlainText(blocks), [blocks]);
  return (
    <>
      <ReplyBody blocks={blocks} />
      <div className="qm-chat-reply-tools">
        <button
          type="button"
          className="qm-quanty-icon-btn qm-chat-reply-tool"
          onClick={() => onCopy(plain)}
          aria-label={copied ? 'Reply copied' : 'Copy reply'}
          title={copied ? 'Copied' : 'Copy reply'}
        >
          {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
        </button>
      </div>
    </>
  );
}

export default function QuantyDrawer(props: QuantyDrawerProps) {
  // The conversation is scoped to the account and sign-in, never to the thread or module, so it
  // survives thread changes and closing the panel. It is held in memory only.
  const sessionKey = quantySessionKey(props.accountId, getSessionToken());
  // Idempotent, so safe during render: the child reads its snapshot on its first render.
  if (getSessionToken()) quantySessions.activate(sessionKey);
  // Also on commit, because the unmount cleanup below resets the store and React Strict Mode re-runs effects.
  // Runs while the panel is closed too: switching account or signing out wipes the conversation.
  useLayoutEffect(() => {
    if (getSessionToken()) quantySessions.activate(sessionKey);
    else quantySessions.reset();
  }, [sessionKey]);
  // Only sign-out wipes the store on unmount. A Strict Mode replay or a remount keeps the session.
  useEffect(() => () => releaseQuantySession(quantySessions, Boolean(getSessionToken())), []);
  if (!props.isOpen) return null;
  // Remount for another account or sign-in: turns, picks and approvals never cross that boundary.
  return <QuantyConversation key={sessionKey} sessionKey={sessionKey} {...props} />;
}

function QuantyConversation({
  sessionKey,
  placement = 'overlay',
  onClose: closeDrawer,
  module,
  activeThread,
  accountId,
  onOpenReply,
  onOpenSettings,
  onApplySearch,
  onOpenCompose,
  onNavigateModule,
  onOpenFolder,
  onWorkspaceChanged,
  onOpenMcpSettings,
  notify,
}: QuantyDrawerProps & { sessionKey: string }) {
  const docked = placement === 'dock';
  const mode = panelMode(docked);
  // Only the first-open focus depends on where the panel opened. The trap, Escape owner and landmark
  // follow the CURRENT placement, so a resize across the dock breakpoint swaps them immediately.
  const [openedDocked] = useState(docked);
  const pendingRestoreRef = useRef<HTMLElement | null>(null);
  const shownDockedRef = useRef(docked);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  /** Turns created while this panel instance was open. Cards on older turns have lost their local state. */
  const liveRef = useRef<Set<string>>(new Set());

  const session = useSyncExternalStore(
    quantySessions.subscribe,
    () => quantySessions.snapshot(sessionKey),
    () => quantySessions.snapshot(sessionKey),
  );
  const { turns, savedDrafts } = session;
  const setTurns = useCallback(
    (next: ChatTurn[] | ((cur: ChatTurn[]) => ChatTurn[])) => {
      quantySessions.update(sessionKey, (cur) => ({
        ...cur,
        turns: typeof next === 'function' ? next(cur.turns) : next,
      }));
    },
    [sessionKey],
  );
  const [input, setInput] = useState('');
  const [announcement, setAnnouncement] = useState('');

  // Phone bottom sheet (Wave 66): only the overlay placement at <=767px. The dock and the desktop overlay
  // never take this path, and panelMode() is unchanged: the sheet is a modal dialog like the overlay.
  const phoneWidth = useSheetMode();
  const sheetMode = !docked && phoneWidth;
  const viewport = useSheetViewport(sheetMode);
  const mcpProbe = useMcpProbe(sheetMode);
  const mcpStatus = deriveMcpStatus(mcpProbe);
  const [snap, setSnap] = useState<OpenSnap>(() => (turns.length > 0 ? 'full' : 'half'));
  const [dragPx, setDragPx] = useState<number | null>(null);
  const dragRef = useRef<{ id: number; startY: number; samples: DragSample[]; moved: boolean } | null>(null);
  const shownSnap = effectiveSnap(snap, viewport.keyboardOpen);
  const previousTurnCount = useRef(turns.length);
  useEffect(() => {
    // A real answer grows the sheet from half to full, as in Gmail's Gemini sheet. Errors and Stop notes do not.
    // The previous count is read and replaced here, outside the state updater, because React may run the
    // updater later (or twice in Strict Mode), after this effect has already stored the new count.
    const last = turns[turns.length - 1];
    const before = previousTurnCount.current;
    previousTurnCount.current = turns.length;
    setSnap((cur) => snapAfterTurns(cur, before, turns.length, last));
  }, [turns]);
  const changeSnap = useCallback((next: OpenSnap) => {
    setSnap(next);
    setAnnouncement(handleValueText(next));
  }, []);
  const onGrabPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { id: event.pointerId, startY: event.clientY, samples: [{ y: event.clientY, t: event.timeStamp }], moved: false };
  };
  const onGrabPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    const delta = event.clientY - drag.startY;
    drag.samples.push({ y: event.clientY, t: event.timeStamp });
    if (drag.samples.length > 12) drag.samples.shift();
    if (!drag.moved && Math.abs(delta) < TAP_SLOP_PX) return;
    drag.moved = true;
    setDragPx(delta);
  };
  const finishGrab = (event: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const delta = event.clientY - drag.startY;
    setDragPx(null);
    if (!drag.moved || cancelled) {
      // A tap is handled by the click event below; keep a flag so that click does not also toggle after a drag.
      if (cancelled) dragRef.current = null;
      return;
    }
    const result = resolveRelease({
      from: snap,
      dragPx: delta,
      velocity: releaseVelocity(withRelease(drag.samples, event.clientY, event.timeStamp)),
      viewportH: viewport.height,
    });
    if (result === 'closed') onClose();
    else changeSnap(result);
  };
  const actions = useQuantyActions();
  // Read once per render; only used to stop offering expired cleanup approvals.
  const now = Date.now();
  const { pending, cancel, run } = actions;
  const sending = pending === 'chat';
  const busy = pending !== null;
  const [expandedSources, setExpandedSources] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({});
  const addStoppedNote = useCallback(
    () => setTurns((cur) => [
      ...cur,
      // Stop only ends this client's wait. The server may still finish the turn, so never
      // promise cancellation or rollback here.
      { id: nextQuantyTurnId(), role: 'assistant', content: 'Stopped waiting. Quanty may still finish this request.', error: true, stopped: true },
    ]),
    [setTurns],
  );
  const onClose = useCallback(() => {
    // Closing mid-request is a Stop: keep the history honest instead of leaving an unanswered prompt.
    if (pending === 'chat') addStoppedNote();
    cancel();
    closeDrawer();
  }, [addStoppedNote, cancel, closeDrawer, pending]);
  const stopChat = useCallback(() => {
    if (pending !== 'chat') return;
    cancel();
    addStoppedNote();
    setAnnouncement('Stopped.');
    inputRef.current?.focus();
  }, [addStoppedNote, cancel, pending]);

  // Layout effects run before the dialog hook's passive effect, so this snapshot is taken before the
  // hook moves focus (to Close) or restores the opener on a placement change.
  useLayoutEffect(() => {
    if (shownDockedRef.current === docked) return;
    // Only a control that has focus right now is restored; focus the user left elsewhere stays there.
    const active = document.activeElement as HTMLElement | null;
    pendingRestoreRef.current = active && panelRef.current?.contains(active) ? active : null;
  }, [docked]);
  // Overlay: shared dialog hook (trap, Escape, restore opener). Dock: inactive, non-modal, no trap.
  useDialogFocus(panelRef, onClose, 'button[aria-label="Close Quanty"]', mode.trapFocus);
  // First open in dock mode: focus the message box once. Never on a later placement change.
  useEffect(() => {
    if (!openedDocked) return;
    const opener = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => {
      const now = document.activeElement;
      if (opener?.isConnected && (!now || now === document.body)) opener.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Declared after useDialogFocus so it runs after the hook's own focus move or opener restore on a
  // placement change, and puts focus back on the control the user was using inside the panel.
  useEffect(() => {
    if (shownDockedRef.current === docked) return;
    shownDockedRef.current = docked;
    const panel = panelRef.current;
    const target = focusToRestore(pendingRestoreRef.current, (el) => !!panel && panel.contains(el));
    pendingRestoreRef.current = null;
    target?.focus();
  }, [docked]);

  useEffect(() => {
    endRef.current?.previousElementSibling?.scrollIntoView({ block: 'start' });
  }, [turns.length, sending]);

  const prompts = useMemo(() => {
    if (activeThread) {
      return [
        'Summarize this email & action items',
        'Draft a concise reply to this thread',
        'Extract dates, meetings, or OTP codes',
        'What else is urgent in my inbox?',
      ];
    }
    if (module === 'calendar') {
      return [
        "What's on my calendar this week?",
        'Schedule a meeting',
        'Find my next upcoming event',
        'Any conflicts in my schedule?',
      ];
    }
    if (module === 'people') {
      return [
        'How many contacts do I have?',
        "Find a contact's email",
        'List my recent contacts',
        'Draft an email to a contact',
      ];
    }
    if (module === 'files') {
      return [
        'Show my recent files',
        'Find PDFs or spreadsheets',
        'Which emails have attachments?',
        'Search files by name',
      ];
    }
    return [
      'Catch me up on my unread emails',
      "What's on my calendar this week?",
      'Find recent emails with attachments',
      'Help me draft a quick follow-up email',
    ];
  }, [activeThread, module]);

  /**
   * Sends one prompt as a chat request. With `retry`, the failed or stopped prompt and the note that
   * followed it are replaced, so the user turn is never duplicated. Chat never performs a write.
   */
  function sendMessage(rawText: string, intent?: QuantyIntent, retry = false) {
    const prompt = rawText.trim();
    if (!prompt || busy) return;
    const thread = activeThread ? { threadId: activeThread.threadId, subject: activeThread.subject } : null;
    const user: ChatTurn = { id: nextQuantyTurnId(), role: 'user', content: prompt, intent, thread, createdAt: Date.now() };
    const next = [...(retry ? retryBase(turns) : turns), user];
    const id = nextQuantyTurnId();
    liveRef.current.add(id);
    const fail = (message: string) => {
      setTurns([...next, { id, role: 'assistant', content: message, error: true }]);
    };
    void run('chat', async (signal) => {
      if (input.trim() === prompt && !retry) setInput('');
      setAnnouncement('Quanty is working.');
      setTurns(next);
      const res = await chatWithQuanty({
        messages: requestMessages(next),
        activeThreadId: thread?.threadId, module, accountId, intent,
      }, signal);
      signal.throwIfAborted();
      if (!res.ok) {
        fail(res.message);
        return;
      }
      const { reply, ...data } = res;
      setTurns([...next, { ...data, id, role: 'assistant', content: reply, thread, createdAt: Date.now() }]);
      setAnnouncement(`Quanty replied. ${reply.slice(0, 240)}`);
    }, () => fail('Could not reach Quanty. Check your connection and retry.'));
  }

  const resetChat = useCallback(() => {
    cancel();
    quantySessions.clear(sessionKey);
    liveRef.current.clear();
    setInput('');
    setExpandedSources({});
    setDraftErrors({});
    setCopiedKey(null);
    setAnnouncement('New conversation.');
    inputRef.current?.focus();
  }, [cancel, sessionKey]);

  const copyText = useCallback(
    async (key: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
      } catch {
        notify('Could not copy to clipboard.', 'error');
      }
    },
    [notify],
  );

  function saveDraftMcp(turnId: string, draft: QuantyChatDraft) {
    if (savedDrafts[turnId]) return;
    void run(turnId, async (signal) => {
      setDraftErrors((cur) => ({ ...cur, [turnId]: '' }));
      const to = draftToAddresses(draft);
      const outcome = await callMcpTool<{ draft?: unknown }>('mail_create_draft', {
        ...(accountId ? { accountId } : {}),
        ...(to.length ? { to } : {}),
        subject: draft.subject, body: draft.body,
      });
      signal.throwIfAborted();
      const id = outcome.ok ? draftIdOf(outcome.data?.draft) : undefined;
      if (!id) throw new Error('Unconfirmed draft');
      quantySessions.update(sessionKey, (cur) => ({ ...cur, savedDrafts: { ...cur.savedDrafts, [turnId]: id } }));
      onWorkspaceChanged?.('mail');
      notify('Saved draft via QuantMail MCP', 'ok');
    }, () => setDraftErrors((cur) => ({ ...cur, [turnId]: 'Could not confirm the save. Check Drafts before retrying.' })));
  }

  const settingsLinks = typeof onOpenSettings === 'function' && (
    <nav className="qm-review-settings" aria-label="Settings shortcuts">
      {SETTINGS.map(([page, label]) => (
        <button key={page} type="button" onClick={() => { onClose(); onOpenSettings(page); }}>{label}</button>
      ))}
    </nav>
  );
  const cardProps = { actions, accountId, onWorkspaceChanged, onClose, onOpenFolder, onOpenCompose };

  const panel = (
      <div
        ref={panelRef}
        id="qm-quanty-drawer"
        tabIndex={-1}
        className={`qm-quanty-drawer${sheetMode ? ' is-sheet' : ''}${dragPx !== null ? ' is-dragging' : ''}`}
        style={sheetMode && viewport.height > 0
          ? { height: dragPx !== null ? dragHeight(snap, dragPx, viewport.height) : sheetHeight(shownSnap, viewport.height) }
          : undefined}
        {...(mode.modal
          ? { role: mode.role, 'aria-modal': true }
          : { role: mode.role })}
        aria-label="Quanty Assistant"
        aria-busy={sending || undefined}
        onKeyDown={mode.panelOwnsEscape ? (event) => {
          // Non-modal: Escape closes only the panel and never reaches the mailbox shortcuts behind it.
          if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            onClose();
          }
        } : undefined}
      >
        {sheetMode ? (
          <button
            type="button"
            className="qm-sheet-grab"
            aria-label={handleLabel(snap)}
            aria-expanded={snap === 'full'}
            aria-controls="qm-quanty-drawer"
            onPointerDown={onGrabPointerDown}
            onPointerMove={onGrabPointerMove}
            onPointerUp={(event) => finishGrab(event, false)}
            onPointerCancel={(event) => finishGrab(event, true)}
            onClick={() => {
              // A drag already resolved on pointer up; only a tap or the keyboard toggles here.
              const moved = dragRef.current?.moved === true;
              dragRef.current = null;
              if (!moved) changeSnap(handleKeyTarget('Enter', snap) ?? snap);
            }}
            onKeyDown={(event) => {
              const next = handleKeyTarget(event.key, snap);
              if (next && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                event.preventDefault();
                changeSnap(next);
              }
            }}
          >
            <span className="qm-quanty-handle" aria-hidden />
          </button>
        ) : (
          <span className="qm-quanty-handle" aria-hidden />
        )}
        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</div>

        {sheetMode ? (
          <div className={`qm-quanty-mcp-status is-${mcpStatus.kind}`} role="status">
            <span className="qm-mcp-dot" aria-hidden />
            <span>{mcpStatus.label}</span>
            <button
              type="button"
              className="qm-mcp-link"
              onClick={() => {
                onClose();
                onOpenMcpSettings();
              }}
            >
              Quanty &amp; MCP settings
            </button>
          </div>
        ) : null}

        <header className="qm-quanty-head">
          <button
            type="button"
            className="qm-quanty-icon-btn"
            onClick={resetChat}
            disabled={turns.length === 0 && !sending}
            aria-label="New conversation"
            title="New conversation"
          >
            <RotateCcw size={17} aria-hidden />
          </button>

          <div className="qm-quanty-head-brand">
            <QuantyMark size={22} />
            <h2>Quanty</h2>
            <span className="qm-quanty-mcp-tag">MCP</span>
          </div>

          <div className="qm-quanty-head-actions">
            <button
              type="button"
              className="qm-quanty-icon-btn"
              onClick={() => {
                onClose();
                onOpenMcpSettings();
              }}
              aria-label="Quanty & MCP settings"
              title="Quanty & MCP settings"
            >
              <SlidersHorizontal size={17} aria-hidden />
            </button>
            <button
              type="button"
              className="qm-quanty-icon-btn"
              onClick={onClose}
              aria-label="Close Quanty"
              title="Close Quanty"
            >
              <X size={18} aria-hidden />
            </button>
          </div>
        </header>

        <div className="qm-quanty-shortcuts" role="group" aria-label="Quanty shortcuts">
          {SHORTCUTS.map(({ label, intent, prompt }) => (
            <button key={intent} type="button" className="qm-chat-followup-chip" disabled={busy}
              onClick={() => sendMessage(prompt, intent)}>{label}</button>
          ))}
        </div>
        <div className="qm-quanty-body qm-quanty-chat">
          {turns.length === 0 ? (
            <div className="qm-quanty-welcome">
              <div className="qm-quanty-welcome-mark">
                <QuantyMark size={48} />
              </div>
              <h3 className="qm-quanty-greeting">How can I help you today?</h3>
              <p className="qm-quanty-sub">
                {module === 'calendar'
                  ? 'Ask about your schedule, or create events and find times.'
                  : module === 'people'
                    ? 'Ask about contacts, or draft an email to anyone in your address book.'
                    : module === 'files'
                      ? 'Ask about attachments, documents, and shared files.'
                      : 'Ask anything about your inbox, calendar, files, or let me draft a reply.'}
              </p>

              {activeThread ? (
                <div className="qm-quanty-context-pill" title={activeThread.subject}>
                  <Mail size={13} aria-hidden />
                  <span>{activeThread.subject || '(no subject)'}</span>
                </div>
              ) : module === 'calendar' ? (
                <div className="qm-quanty-context-pill">
                  <CalendarDays size={13} aria-hidden />
                  <span>Calendar</span>
                </div>
              ) : module === 'people' ? (
                <div className="qm-quanty-context-pill">
                  <Users size={13} aria-hidden />
                  <span>People</span>
                </div>
              ) : module === 'files' ? (
                <div className="qm-quanty-context-pill">
                  <FolderOpen size={13} aria-hidden />
                  <span>Files</span>
                </div>
              ) : null}

              <div className="qm-quanty-prompts">
                {prompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="qm-quanty-prompt-card"
                    onClick={() => void sendMessage(prompt)}
                  >
                    <span>{prompt}</span>
                    <ArrowUp size={14} aria-hidden className="qm-prompt-arrow" />
                  </button>
                ))}
              </div>
              {settingsLinks}
            </div>
          ) : (
            <div className="qm-chat-list">
              {turns.map((turn, idx) => {
                const isLast = idx === turns.length - 1;
                if (turn.role === 'user') {
                  const switched = contextChanged(turns, idx);
                  return (
                    <div key={turn.id} className="qm-chat-row user">
                      {switched || (idx === 0 && turn.thread) ? (
                        <div className="qm-chat-context-note" title={turn.thread?.subject}>
                          <Mail size={12} aria-hidden />
                          <span>{turn.thread ? `About: ${turn.thread.subject || '(no subject)'}` : 'No email open'}</span>
                        </div>
                      ) : null}
                      <div className="qm-chat-bubble user">{turn.content}</div>
                      {/\b(settings?|preferences?|swipes?|appearance|themes?|dark mode|accounts?|mcp)\b/i.test(turn.content) && settingsLinks}
                    </div>
                  );
                }

                if (turn.error) {
                  return (
                    <div key={turn.id} className="qm-chat-row assistant">
                      <div className="qm-chat-avatar" aria-hidden>
                        <QuantyMark size={20} animated={false} />
                      </div>
                      <div className="qm-quanty-error" role="alert">
                        <span>{turn.content}</span>
                        {isLast && !busy && turns[idx - 1]?.role === 'user' ? (
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => sendMessage(turns[idx - 1]!.content, turns[idx - 1]!.intent, true)}
                          >
                            Retry
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                }

                const sourcesCount = turn.sources?.length ?? 0;
                const srcOpen = Boolean(expandedSources[turn.id]);
                // Review cards keep their state only while this panel instance is open. After a close and
                // reopen they would offer the same write again (a second event, an expired approval),
                // so older turns show the reply as text and ask the user to start the action again.
                const cardsLive = liveRef.current.has(turn.id);
                const staleCards = staleReviewCards(turn, liveRef.current);
                const approvalId = liveApprovalId(turn, now);

                return (
                  <div key={turn.id} className="qm-chat-row assistant">
                    <div className="qm-chat-avatar" aria-hidden>
                      <QuantyMark size={20} animated={false} />
                    </div>
                    <div className="qm-chat-assistant-col">
                      <AssistantReply
                        text={turn.content}
                        copied={copiedKey === `reply-${turn.id}`}
                        onCopy={(plain) => void copyText(`reply-${turn.id}`, plain)}
                      />
                      {staleCards ? (
                        <p className="qm-review-note">This review closed with the panel. Run the shortcut again to review it.</p>
                      ) : null}
                      {turn.brief && (
                        <section className="qm-chat-card qm-review" aria-label="Today">
                          <div className="qm-chat-card-label">Today · {turn.brief.timeZone}</div>
                          <dl className="qm-brief-counts">
                            {(['unread', 'flagged', 'meetings'] as const).map((key) => (
                              <div key={key}><dt>{key}</dt><dd>{turn.brief![key] ?? <small>Unavailable</small>}</dd></div>
                            ))}
                          </dl>
                        </section>
                      )}
                      {cardsLive && turn.intent === 'cleanup' && !!turn.candidates?.length && (
                        <CleanupCard actions={actions} turnId={turn.id} candidates={turn.candidates}
                          approvalId={approvalId} onWorkspaceChanged={onWorkspaceChanged} />
                      )}
                      {cardsLive && turn.intent === 'reply-file' && (
                        <ReplyFileCard {...cardProps} turnId={turn.id} thread={turn.thread} initialBody={turn.draft?.body}
                          sources={turn.sources ?? []} onOpenReply={onOpenReply} />
                      )}
                      {cardsLive && turn.intent === 'meeting' && (
                        <MeetingCard {...cardProps} turnId={turn.id} onNavigateModule={onNavigateModule}
                          suggestion={turn.detectedEvents?.[0]} people={turn.sources?.filter((s) => s.kind === 'person') ?? []} />
                      )}

                      {turn.detectedOtp ? (
                        <div className="qm-chat-card qm-chat-otp">
                          <div>
                            <span className="qm-chat-card-label">Verification code</span>
                            <code className="mono">{turn.detectedOtp}</code>
                          </div>
                          <button
                            type="button"
                            className="qm-chat-pill-btn"
                            onClick={() => void copyText(`otp-${turn.id}`, turn.detectedOtp!)}
                          >
                            {copiedKey === `otp-${turn.id}` ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                            {copiedKey === `otp-${turn.id}` ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                      ) : null}

                      {turn.draft && !turn.intent ? (
                        <div className="qm-chat-card">
                          <div className="qm-chat-card-label">Suggested draft</div>
                          {turn.draft.subject ? (
                            <div className="qm-chat-card-title">{turn.draft.subject}</div>
                          ) : null}
                          <div className="qm-quanty-pre">{turn.draft.body}</div>
                          <div className="qm-chat-actions">
                            <button
                              type="button"
                              className="qm-chat-pill-btn"
                              onClick={() => void copyText(`draft-${turn.id}`, turn.draft!.body)}
                            >
                              {copiedKey === `draft-${turn.id}` ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                              {copiedKey === `draft-${turn.id}` ? 'Copied' : 'Copy'}
                            </button>
                            <button
                              type="button"
                              className="qm-chat-pill-btn primary"
                              disabled={busy}
                              onClick={() => {
                                const to = draftToAddresses(turn.draft!);
                                onOpenCompose({
                                  ...(to.length ? { to } : {}),
                                  subject: turn.draft!.subject,
                                  body: turn.draft!.body,
                                });
                                onClose();
                              }}
                            >
                              <Mail size={13} aria-hidden />
                              Open composer
                            </button>
                            {savedDrafts[turn.id] ? null : (
                              <button
                                type="button"
                                className="qm-chat-pill-btn"
                                disabled={busy}
                                onClick={() => void saveDraftMcp(turn.id, turn.draft!)}
                              >
                                {pending === turn.id ? <Loader2 size={13} className="qs-spin" aria-hidden /> : <Mail size={13} aria-hidden />}
                                Save Draft
                              </button>
                            )}
                          </div>
                          {draftErrors[turn.id] && <div className="qm-quanty-error" role="alert">{draftErrors[turn.id]}</div>}
                          {savedDrafts[turn.id] ? (
                            <div className="qm-chat-saved-row">
                              <span className="qm-chat-saved-note" role="status">
                                <Check size={13} aria-hidden />
                                Saved to Drafts
                              </span>
                              <button
                                type="button"
                                className="qm-chat-pill-btn"
                                onClick={() => {
                                  onClose();
                                  onOpenFolder?.('DRAFTS');
                                }}
                              >
                                <Folder size={13} aria-hidden />
                                Open Drafts
                              </button>
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {cardsLive && !turn.intent && turn.detectedEvents?.map((suggestion, index) => (
                        <MeetingCard {...cardProps} key={index} turnId={`${turn.id}-ev-${index}`}
                          suggestion={suggestion} onNavigateModule={onNavigateModule} />
                      ))}

                      {turn.searchQuery ? (
                        <div className="qm-chat-actions">
                          <button
                            type="button"
                            className="qm-chat-pill-btn primary"
                            onClick={() => {
                              onNavigateModule('mail');
                              onApplySearch(turn.searchQuery!);
                              onClose();
                            }}
                          >
                            <Search size={13} aria-hidden />
                            Search &ldquo;{turn.searchQuery}&rdquo;
                          </button>
                        </div>
                      ) : null}

                      {sourcesCount > 0 ? (
                        <div className="qm-chat-sources">
                          <button
                            type="button"
                            className="qm-chat-sources-toggle"
                            aria-expanded={srcOpen}
                            onClick={() =>
                              setExpandedSources((cur) => ({ ...cur, [turn.id]: !cur[turn.id] }))
                            }
                          >
                            <ChevronDown size={14} className={srcOpen ? 'open' : undefined} aria-hidden />
                            <span>Sources ({sourcesCount})</span>
                          </button>
                          {srcOpen ? (
                            <div className="qm-chat-sources-list">
                              {turn.sources!.map((src) => {
                                const destination = sourceDestination(src);
                                const Icon = src.kind === 'thread' ? Mail : src.kind === 'event' ? Calendar : src.kind === 'person' ? Users : FileText;
                                return (
                                  <button
                                    key={`${src.kind}:${src.id}`}
                                    type="button"
                                    className="qm-chat-source-pill"
                                    disabled={!destination}
                                    title={destination ? src.title : 'Calendar or start time unavailable'}
                                    onClick={() => {
                                      if (!destination) return;
                                      onNavigateModule(destination.module, destination.target);
                                      onClose();
                                    }}
                                  >
                                    <Icon size={13} aria-hidden />
                                    <span>{src.title}</span>
                                  </button>
                                );
                              })}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {isLast && !busy && turn.followUps && turn.followUps.length > 0 ? (
                        <div className="qm-chat-followups">
                          {turn.followUps.map((f) => (
                            <button
                              key={f}
                              type="button"
                              className="qm-chat-followup-chip"
                              onClick={() => void sendMessage(f)}
                            >
                              {f}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}

              {sending ? (
                <div className="qm-chat-row assistant">
                  <div className="qm-chat-avatar" aria-hidden>
                    <QuantyMark size={20} />
                  </div>
                  <div className="qm-chat-thinking">
                    <span className="qm-thinking-dot" aria-hidden />
                    <span className="qm-thinking-dot" aria-hidden />
                    <span className="qm-thinking-dot" aria-hidden />
                    <span>Working on your request…</span>
                    <button type="button" className="btn sm qm-quanty-stop-inline" onClick={stopChat}>Stop</button>
                  </div>
                </div>
              ) : null}
              <div ref={endRef} />
            </div>
          )}
        </div>

        <form
          className="qm-quanty-composer"
          onSubmit={(event) => {
            event.preventDefault();
            void sendMessage(input);
          }}
        >
          <div className="qm-quanty-input-pill">
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder={activeThread ? 'Ask about this email, or find, draft, schedule…' : 'Find, draft, schedule, or ask anything…'}
              aria-label="Message Quanty"
              maxLength={4000}
              readOnly={sending}
              aria-readonly={sending || undefined}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void sendMessage(input);
                }
              }}
            />
            {sending ? (
              <button
                type="button"
                className="qm-quanty-send ready qm-quanty-stop"
                onClick={stopChat}
                aria-label="Stop generating"
                title="Stop generating"
              >
                <Square size={14} fill="currentColor" aria-hidden />
              </button>
            ) : (
              <button
                type="submit"
                className={`qm-quanty-send${input.trim() ? ' ready' : ''}`}
                disabled={busy || !input.trim()}
                aria-label="Send message"
              >
                <ArrowUp size={18} aria-hidden />
              </button>
            )}
          </div>
          <div className="qm-quanty-disclaimer">
            {sheetMode ? 'Quanty can make mistakes. Check important details.' : (
              <>
                Quanty uses live QuantMail MCP ·{' '}
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenMcpSettings();
                  }}
                >
                  MCP settings
                </button>
              </>
            )}
          </div>
        </form>
      </div>
  );

  if (docked) return <div className="qm-quanty-dockwrap">{panel}</div>;
  return (
    <div
      className={`qm-quanty-overlay${sheetMode ? ' is-sheet-overlay' : ''}`}
      style={sheetMode && viewport.height > 0 ? { ...sheetFrame(viewport), bottom: 'auto' } : undefined}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {panel}
    </div>
  );
}
