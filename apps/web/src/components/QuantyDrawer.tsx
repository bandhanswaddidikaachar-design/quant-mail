'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  Users,
  X,
} from 'lucide-react';
import {
  chatWithQuanty,
  type QuantyChatDraft,
  type QuantyChatSuccess,
  type QuantyIntent,
} from '@/lib/api-ai';
import { callMcpTool } from '@/lib/api-mcp';
import type { SuiteModule, SuiteTarget } from '@/lib/app-shell';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import type { ComposePrefill } from './ComposeModal';
import { CleanupCard } from './quanty/CleanupCard';
import { MeetingCard } from './quanty/MeetingCard';
import { ReplyFileCard } from './quanty/ReplyFileCard';
import { useQuantyActions } from './quanty/useQuantyActions';
import { draftIdOf, SETTINGS, SHORTCUTS, sourceDestination } from './quanty/workspace';
import { QuantyMark } from './shell/icons';
import type { NotifyKind } from './ThreadView';

interface ChatTurn extends Partial<Omit<QuantyChatSuccess, 'ok' | 'reply'>> {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thread?: QuantyDrawerProps['activeThread'];
  error?: boolean;
}

export interface QuantyDrawerProps {
  isOpen: boolean;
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

export default function QuantyDrawer(props: QuantyDrawerProps) {
  if (!props.isOpen) return null;
  // Remount before displaying another scope: previous turns, picks and approvals stay private.
  const scope = JSON.stringify([props.accountId, props.module, props.activeThread?.threadId]);
  return <QuantyConversation key={scope} {...props} />;
}

function QuantyConversation({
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
}: QuantyDrawerProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const turnSeqRef = useRef(0);

  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const actions = useQuantyActions();
  const { pending, cancel, run } = actions;
  const sending = pending === 'chat';
  const busy = pending !== null;
  const [expandedSources, setExpandedSources] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [savedDrafts, setSavedDrafts] = useState<Record<string, string>>({});
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({});
  const onClose = useCallback(() => {
    cancel();
    closeDrawer();
  }, [cancel, closeDrawer]);

  useDialogFocus(panelRef, onClose, 'button[aria-label="Close Quanty"]');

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

  const nextId = () => {
    turnSeqRef.current += 1;
    return `turn-${turnSeqRef.current}`;
  };

  function sendMessage(rawText: string, intent?: QuantyIntent, retry = false) {
    const prompt = rawText.trim();
    if (!prompt || busy) return;
    const user: ChatTurn = { id: nextId(), role: 'user', content: prompt, intent };
    const next = [...(retry ? turns.slice(0, -2) : turns), user];
    const thread = activeThread ? { threadId: activeThread.threadId, subject: activeThread.subject } : null;
    const id = nextId();
    const fail = (message: string) => setTurns([...next, { id, role: 'assistant', content: message, error: true }]);
    void run('chat', async (signal) => {
      if (input.trim() === prompt && !retry) setInput('');
      setTurns(next);
      const res = await chatWithQuanty({
        messages: next.filter((t) => !t.error).map(({ role, content }) => ({ role, content })),
        activeThreadId: thread?.threadId, module, accountId, intent,
      }, signal);
      signal.throwIfAborted();
      if (!res.ok) {
        fail(res.message);
        return;
      }
      const { reply, ...data } = res;
      setTurns([...next, { ...data, id, role: 'assistant', content: reply, thread }]);
    }, () => fail('Could not reach Quanty. Check your connection and retry.'));
  }

  const resetChat = useCallback(() => {
    cancel();
    setTurns([]);
    setInput('');
    setExpandedSources({});
    setSavedDrafts({});
    setDraftErrors({});
    setCopiedKey(null);
    inputRef.current?.focus();
  }, [cancel]);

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
      const outcome = await callMcpTool<{ draft?: unknown }>('mail_create_draft', {
        ...(accountId ? { accountId } : {}),
        ...(draft.to ? { to: [draft.to] } : {}),
        subject: draft.subject, body: draft.body,
      });
      signal.throwIfAborted();
      const id = outcome.ok ? draftIdOf(outcome.data?.draft) : undefined;
      if (!id) throw new Error('Unconfirmed draft');
      setSavedDrafts((cur) => ({ ...cur, [turnId]: id }));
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
  const cardProps = { actions, accountId, onWorkspaceChanged, onClose, onOpenFolder };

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
                  return (
                    <div key={turn.id} className="qm-chat-row user">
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
                            onClick={() => sendMessage(turns[idx - 1].content, turns[idx - 1].intent, true)}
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
                      <div aria-live="polite"><ReplyBody text={turn.content} /></div>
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
                      {turn.intent === 'cleanup' && !!turn.candidates?.length && (
                        <CleanupCard actions={actions} turnId={turn.id} candidates={turn.candidates}
                          approvalId={turn.approvalId} onWorkspaceChanged={onWorkspaceChanged} />
                      )}
                      {turn.intent === 'reply-file' && (
                        <ReplyFileCard {...cardProps} turnId={turn.id} thread={turn.thread} initialBody={turn.draft?.body}
                          sources={turn.sources ?? []} onOpenReply={onOpenReply} />
                      )}
                      {turn.intent === 'meeting' && (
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
                                onOpenCompose({
                                  ...(turn.draft!.to ? { to: [turn.draft!.to] } : {}),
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

                      {!turn.intent && turn.detectedEvents?.map((suggestion, index) => (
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
              maxLength={4000}
              readOnly={sending}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void sendMessage(input);
                }
              }}
            />
            <button
              type="submit"
              className={`qm-quanty-send${input.trim() ? ' ready' : ''}`}
              disabled={busy || !input.trim()}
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
