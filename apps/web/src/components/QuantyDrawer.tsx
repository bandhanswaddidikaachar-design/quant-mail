'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Calendar,
  CalendarDays,
  CalendarPlus,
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
  Send,
  SlidersHorizontal,
  Users,
  X,
} from 'lucide-react';
import {
  chatWithQuanty,
  type QuantyChatDraft,
  type QuantyChatMessage,
  type QuantyChatSource,
  type QuantyDetectedEvent,
} from '@/lib/api-ai';
import { callMcpTool } from '@/lib/api-mcp';
import type { SuiteModule, SuiteTarget } from '@/lib/app-shell';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import type { ComposePrefill } from './ComposeModal';
import { QuantyMark } from './shell/icons';
import type { NotifyKind } from './ThreadView';

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sources?: QuantyChatSource[];
  draft?: QuantyChatDraft;
  detectedEvents?: QuantyDetectedEvent[];
  detectedOtp?: string | null;
  searchQuery?: string;
  followUps?: string[];
  error?: boolean;
}

export interface QuantyDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  module?: SuiteModule;
  activeThread?: { threadId: string; subject: string } | null;
  onApplySearch: (query: string) => void;
  onOpenCompose: (prefill: ComposePrefill) => void;
  onNavigateModule: (module: SuiteModule, target?: SuiteTarget) => void;
  /** Jump to a specific mail folder (e.g. DRAFTS) after a Quanty MCP write. */
  onOpenFolder?: (folder: string) => void;
  /** Fired after a Quanty MCP write so the suite refreshes counts and module data. */
  onWorkspaceChanged?: (scope: 'mail' | 'calendar' | 'people' | 'files') => void;
  onOpenMcpSettings: () => void;
  notify: (message: string, kind?: NotifyKind) => void;
}

function eventWindow(ev: QuantyDetectedEvent): { start: string; end: string } {
  const parsed = ev.startDate ? Date.parse(ev.startDate) : NaN;
  const startMs = Number.isFinite(parsed) ? parsed : Date.now() + 86_400_000;
  return {
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + 3_600_000).toISOString(),
  };
}

/** Renders plain text reply safely into paragraphs and bullet lists (no dangerouslySetInnerHTML). */
function ReplyBody({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const out: Array<{ kind: 'p' | 'ul'; items: string[] }> = [];
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    let listBuf: string[] = [];
    let paraBuf: string[] = [];

    const flushPara = () => {
      if (paraBuf.length === 0) return;
      out.push({ kind: 'p', items: [paraBuf.join(' ')] });
      paraBuf = [];
    };
    const flushList = () => {
      if (listBuf.length === 0) return;
      out.push({ kind: 'ul', items: listBuf });
      listBuf = [];
    };

    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        flushPara();
        flushList();
        continue;
      }
      if (/^[-•*]\s+/.test(line)) {
        flushPara();
        listBuf.push(line.replace(/^[-•*]\s+/, ''));
      } else {
        flushList();
        paraBuf.push(line);
      }
    }
    flushPara();
    flushList();
    return out;
  }, [text]);

  return (
    <div className="qm-chat-prose">
      {blocks.map((block, idx) =>
        block.kind === 'ul' ? (
          <ul key={idx}>
            {block.items.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        ) : (
          <p key={idx}>{block.items[0]}</p>
        ),
      )}
    </div>
  );
}

export default function QuantyDrawer({
  isOpen,
  onClose,
  module,
  activeThread,
  onApplySearch,
  onOpenCompose,
  onNavigateModule,
  onOpenFolder,
  onWorkspaceChanged,
  onOpenMcpSettings,
  notify,
}: QuantyDrawerProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const turnSeqRef = useRef(0);

  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [lastPrompt, setLastPrompt] = useState<string | null>(null);
  const [expandedSources, setExpandedSources] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [savingDraftId, setSavingDraftId] = useState<string | null>(null);
  const [savingEventKey, setSavingEventKey] = useState<string | null>(null);
  const [savedDrafts, setSavedDrafts] = useState<Record<string, { draftId?: string }>>({});
  const [savedEvents, setSavedEvents] = useState<Record<string, SuiteTarget>>({});

  useDialogFocus(panelRef, onClose, 'button[aria-label="Close Quanty"]', isOpen);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setTimeout(() => {
      endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [isOpen, turns.length, sending]);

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
        'Schedule a meeting tomorrow at 3pm',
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

  const nextId = () => {
    turnSeqRef.current += 1;
    return `turn-${turnSeqRef.current}`;
  };

  const sendMessage = useCallback(
    async (rawText: string, replaceTrailingError = false) => {
      const prompt = rawText.trim();
      if (!prompt || sending) return;
      setInput('');
      setLastPrompt(prompt);

      const baseTurns = replaceTrailingError
        ? turns.filter((t, i) => !(i === turns.length - 1 && t.error))
        : turns;

      const userTurn: ChatTurn = { id: nextId(), role: 'user', content: prompt };
      const historyForApi: QuantyChatMessage[] = [
        ...baseTurns.filter((t) => !t.error).map((t) => ({ role: t.role, content: t.content })),
        ...(replaceTrailingError && baseTurns[baseTurns.length - 1]?.role === 'user'
          ? []
          : [{ role: 'user' as const, content: prompt }]),
      ];

      setTurns(replaceTrailingError && baseTurns[baseTurns.length - 1]?.role === 'user' ? baseTurns : [...baseTurns, userTurn]);
      setSending(true);
      try {
        const res = await chatWithQuanty({
          messages: historyForApi,
          ...(activeThread?.threadId ? { activeThreadId: activeThread.threadId } : {}),
          ...(module ? { module } : {}),
        });
        if (res.ok) {
          setTurns((cur) => [
            ...cur,
            {
              id: nextId(),
              role: 'assistant',
              content: res.reply,
              sources: res.sources,
              draft: res.draft,
              detectedEvents: res.detectedEvents,
              detectedOtp: res.detectedOtp,
              searchQuery: res.searchQuery,
              followUps: res.followUps,
            },
          ]);
        } else {
          setTurns((cur) => [
            ...cur,
            { id: nextId(), role: 'assistant', content: res.message, error: true },
          ]);
        }
      } finally {
        setSending(false);
      }
    },
    [activeThread?.threadId, module, sending, turns],
  );

  const resetChat = useCallback(() => {
    setTurns([]);
    setInput('');
    setLastPrompt(null);
    setExpandedSources({});
    setSavedDrafts({});
    setSavedEvents({});
    inputRef.current?.focus();
  }, []);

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

  const saveDraftMcp = useCallback(
    async (turnId: string, draft: QuantyChatDraft) => {
      setSavingDraftId(turnId);
      try {
        const outcome = await callMcpTool<{ result?: { draft?: { id?: string; draftId?: string } } }>('mail_create_draft', {
          ...(draft.to ? { to: [draft.to] } : {}),
          subject: draft.subject,
          body: draft.body,
        });
        if (outcome.ok) {
          const saved = outcome.data?.result?.draft;
          setSavedDrafts((cur) => ({ ...cur, [turnId]: { draftId: saved?.draftId ?? saved?.id } }));
          onWorkspaceChanged?.('mail');
          notify('Saved draft via QuantMail MCP', 'ok');
        } else {
          notify(outcome.message, 'error');
        }
      } finally {
        setSavingDraftId(null);
      }
    },
    [notify, onWorkspaceChanged],
  );

  const saveDetectedEvent = useCallback(
    async (key: string, ev: QuantyDetectedEvent) => {
      setSavingEventKey(key);
      try {
        const win = eventWindow(ev);
        const outcome = await callMcpTool<{
          result?: { event?: { id?: string; calendarId?: string; start?: string; occurrenceStart?: string; title?: string } };
        }>('calendar_create_event', {
          title: ev.title,
          start: win.start,
          end: win.end,
          description: ev.dateHint ? `Suggested by Quanty: ${ev.dateHint}` : 'Added from Quanty chat',
        });
        if (outcome.ok) {
          const raw = outcome.data?.result?.event;
          const savedEvent: SuiteTarget = {
            kind: 'event',
            id: raw?.id || key,
            calendarId: raw?.calendarId || '',
            start: raw?.occurrenceStart || raw?.start || win.start,
            title: raw?.title || ev.title,
          };
          setSavedEvents((cur) => ({ ...cur, [key]: savedEvent }));
          onWorkspaceChanged?.('calendar');
          notify(`Saved "${ev.title}" to Calendar`, 'ok');
        } else {
          notify(outcome.message, 'error');
        }
      } finally {
        setSavingEventKey(null);
      }
    },
    [notify, onWorkspaceChanged],
  );

  const openSource = useCallback(
    (src: QuantyChatSource) => {
      if (src.kind === 'thread') {
        onNavigateModule('mail', { kind: 'mail', threadId: src.id });
      } else if (src.kind === 'event') {
        onNavigateModule('calendar', {
          kind: 'event',
          id: src.id,
          calendarId: src.calendarId ?? '',
          start: src.start ?? new Date().toISOString(),
          title: src.title,
        });
      } else {
        onNavigateModule('files', { kind: 'file', id: src.id, name: src.title });
      }
      onClose();
    },
    [onClose, onNavigateModule],
  );

  if (!isOpen) return null;

  return (
    <div
      className="qm-quanty-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        id="qm-quanty-drawer"
        tabIndex={-1}
        className="qm-quanty-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Quanty Assistant"
      >
        <span className="qm-quanty-handle" aria-hidden />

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

        <div className="qm-quanty-body qm-quanty-chat" aria-live="polite">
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
            </div>
          ) : (
            <div className="qm-chat-list">
              {turns.map((turn, idx) => {
                const isLast = idx === turns.length - 1;
                if (turn.role === 'user') {
                  return (
                    <div key={turn.id} className="qm-chat-row user">
                      <div className="qm-chat-bubble user">{turn.content}</div>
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
                        {lastPrompt ? (
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => void sendMessage(lastPrompt, true)}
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

                return (
                  <div key={turn.id} className="qm-chat-row assistant">
                    <div className="qm-chat-avatar" aria-hidden>
                      <QuantyMark size={20} animated={false} />
                    </div>
                    <div className="qm-chat-assistant-col">
                      <ReplyBody text={turn.content} />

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

                      {turn.draft ? (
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
                              onClick={() => {
                                onOpenCompose({
                                  ...(turn.draft!.to ? { to: [turn.draft!.to] } : {}),
                                  subject: turn.draft!.subject,
                                  body: turn.draft!.body,
                                });
                                onClose();
                              }}
                            >
                              <Send size={13} aria-hidden />
                              Insert
                            </button>
                            {savedDrafts[turn.id] ? null : (
                              <button
                                type="button"
                                className="qm-chat-pill-btn"
                                disabled={savingDraftId === turn.id}
                                onClick={() => void saveDraftMcp(turn.id, turn.draft!)}
                              >
                                {savingDraftId === turn.id ? <Loader2 size={13} className="qs-spin" aria-hidden /> : <Mail size={13} aria-hidden />}
                                Save Draft
                              </button>
                            )}
                          </div>
                          {savedDrafts[turn.id] ? (
                            <div className="qm-chat-saved-row">
                              <span className="qm-chat-saved-note">
                                <Check size={13} aria-hidden />
                                Saved to Drafts
                              </span>
                              <button
                                type="button"
                                className="qm-chat-pill-btn"
                                onClick={() => {
                                  onWorkspaceChanged?.('mail');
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

                      {turn.detectedEvents && turn.detectedEvents.length > 0 ? (
                        <div className="qm-chat-card">
                          <div className="qm-chat-card-label">Calendar suggestion</div>
                          {turn.detectedEvents.map((ev, eIdx) => {
                            const evKey = `${turn.id}-ev-${eIdx}`;
                            return (
                              <div key={evKey} className="qm-quanty-event-block">
                                <div className="qm-quanty-event">
                                  <div>
                                    <div className="qm-chat-card-title">{ev.title}</div>
                                    <div className="qm-quanty-row-meta">{ev.dateHint || ev.startDate || 'Suggested time'}</div>
                                  </div>
                                  {savedEvents[evKey] ? null : (
                                    <button
                                      type="button"
                                      className="qm-chat-pill-btn primary"
                                      disabled={savingEventKey === evKey}
                                      onClick={() => void saveDetectedEvent(evKey, ev)}
                                    >
                                      {savingEventKey === evKey ? (
                                        <Loader2 size={13} className="qs-spin" aria-hidden />
                                      ) : (
                                        <CalendarPlus size={13} aria-hidden />
                                      )}
                                      Save to Calendar
                                    </button>
                                  )}
                                </div>
                                {savedEvents[evKey] ? (
                                  <div className="qm-chat-saved-row">
                                    <span className="qm-chat-saved-note">
                                      <Check size={13} aria-hidden />
                                      Saved to Calendar
                                    </span>
                                    <button
                                      type="button"
                                      className="qm-chat-pill-btn primary"
                                      onClick={() => {
                                        const target = savedEvents[evKey];
                                        onClose();
                                        if (target) onNavigateModule('calendar', target);
                                        else onNavigateModule('calendar');
                                      }}
                                    >
                                      <CalendarDays size={13} aria-hidden />
                                      View in Calendar
                                    </button>
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      ) : null}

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
                              {turn.sources!.map((src) => (
                                <button
                                  key={`${src.kind}:${src.id}`}
                                  type="button"
                                  className="qm-chat-source-pill"
                                  onClick={() => openSource(src)}
                                >
                                  {src.kind === 'thread' ? (
                                    <Mail size={13} aria-hidden />
                                  ) : src.kind === 'event' ? (
                                    <Calendar size={13} aria-hidden />
                                  ) : (
                                    <FileText size={13} aria-hidden />
                                  )}
                                  <span>{src.title}</span>
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {isLast && !sending && turn.followUps && turn.followUps.length > 0 ? (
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
                <div className="qm-chat-row assistant" role="status">
                  <div className="qm-chat-avatar" aria-hidden>
                    <QuantyMark size={20} />
                  </div>
                  <div className="qm-chat-thinking">
                    <span className="qm-thinking-dot" />
                    <span className="qm-thinking-dot" />
                    <span className="qm-thinking-dot" />
                    <span>Checking your workspace…</span>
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
              placeholder="Ask Quanty…"
              aria-label="Message Quanty"
              disabled={sending}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void sendMessage(input);
                }
              }}
            />
            <button
              type="submit"
              className={`qm-quanty-send${input.trim() ? ' ready' : ''}`}
              disabled={sending || !input.trim()}
              aria-label="Send message"
            >
              {sending ? <Loader2 size={17} className="qs-spin" aria-hidden /> : <ArrowUp size={18} aria-hidden />}
            </button>
          </div>
          <div className="qm-quanty-disclaimer">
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
          </div>
        </form>
      </div>
    </div>
  );
}
