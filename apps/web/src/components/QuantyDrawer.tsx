'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CalendarPlus,
  Check,
  Copy,
  ExternalLink,
  FileText,
  Loader2,
  Mail,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import {
  assistDraftWithQuanty,
  smartSearchWithQuanty,
  summarizeThreadWithQuanty,
  type DraftAssistMode,
  type QuantyDetectedEvent,
  type QuantySmartSearchSuccess,
  type QuantyThreadSummarySuccess,
} from '@/lib/api-ai';
import { callMcpTool } from '@/lib/api-mcp';
import type { SuiteModule } from '@/lib/app-shell';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import type { ComposePrefill } from './ComposeModal';
import type { NotifyKind } from './ThreadView';

type DrawerTab = 'briefing' | 'thread' | 'search' | 'draft';

interface BriefingData {
  threads: Array<{ threadId: string; subject: string; primarySender: string; unread: boolean; lastMessageAt: string }>;
  totalThreads: number;
  events: Array<{ id: string; title: string; occurrenceStart: string; occurrenceEnd: string; location?: string }>;
  totalEvents: number;
  files: Array<{ id: string; filename: string; sizeBytes: number; kind: string; threadId: string }>;
  totalFiles: number;
}

const DRAFT_MODES: Array<{ value: DraftAssistMode; label: string }> = [
  { value: 'formal', label: 'Formal' },
  { value: 'concise', label: 'Concise' },
  { value: 'friendly', label: 'Friendly' },
  { value: 'hinglish', label: 'Hinglish' },
];

export interface QuantyDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  activeThread?: { threadId: string; subject: string } | null;
  onOpenThread: (threadId: string) => void;
  onApplySearch: (query: string) => void;
  onOpenCompose: (prefill: ComposePrefill) => void;
  onNavigateModule: (module: SuiteModule) => void;
  onOpenMcpSettings: () => void;
  notify: (message: string, kind?: NotifyKind) => void;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function eventWindow(ev: QuantyDetectedEvent): { start: string; end: string } {
  const parsed = ev.startDate ? Date.parse(ev.startDate) : NaN;
  const startMs = Number.isFinite(parsed) ? parsed : Date.now() + 86_400_000;
  return {
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + 3_600_000).toISOString(),
  };
}

export default function QuantyDrawer({
  isOpen,
  onClose,
  activeThread,
  onOpenThread,
  onApplySearch,
  onOpenCompose,
  onNavigateModule,
  onOpenMcpSettings,
  notify,
}: QuantyDrawerProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<DrawerTab>('briefing');
  const [briefing, setBriefing] = useState<BriefingData | null>(null);
  const [briefingLoading, setBriefingLoading] = useState(false);
  const [briefingError, setBriefingError] = useState<string | null>(null);

  const [summary, setSummary] = useState<QuantyThreadSummarySuccess | null>(null);
  const [summaryOtp, setSummaryOtp] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [savingEventIdx, setSavingEventIdx] = useState<number | null>(null);

  const [searchPrompt, setSearchPrompt] = useState('');
  const [searchResult, setSearchResult] = useState<QuantySmartSearchSuccess | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  const [draftMode, setDraftMode] = useState<DraftAssistMode>('concise');
  const [draftSubject, setDraftSubject] = useState('');
  const [draftPrompt, setDraftPrompt] = useState('');
  const [draftResult, setDraftResult] = useState<{ subject: string; body: string } | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftLoading, setDraftLoading] = useState(false);
  const [draftSaving, setDraftSaving] = useState(false);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useDialogFocus(panelRef, onClose, 'button[aria-label="Close Quanty"]', isOpen);

  const loadBriefing = useCallback(async () => {
    setBriefingLoading(true);
    setBriefingError(null);
    try {
      const [mailRes, calRes, filesRes] = await Promise.all([
        callMcpTool<{ threads?: BriefingData['threads']; total?: number }>('mail_search', { folder: 'INBOX', limit: 6 }),
        callMcpTool<{ events?: BriefingData['events']; total?: number }>('calendar_list_events', {}),
        callMcpTool<{ files?: BriefingData['files']; total?: number }>('files_list', { limit: 5 }),
      ]);
      if (!mailRes.ok && !calRes.ok && !filesRes.ok) {
        setBriefingError(mailRes.message || 'Could not reach QuantMail MCP tools.');
        return;
      }
      setBriefing({
        threads: mailRes.ok && Array.isArray(mailRes.data?.threads) ? mailRes.data.threads : [],
        totalThreads: mailRes.ok && typeof mailRes.data?.total === 'number' ? mailRes.data.total : 0,
        events: calRes.ok && Array.isArray(calRes.data?.events) ? calRes.data.events : [],
        totalEvents: calRes.ok && typeof calRes.data?.total === 'number' ? calRes.data.total : 0,
        files: filesRes.ok && Array.isArray(filesRes.data?.files) ? filesRes.data.files : [],
        totalFiles: filesRes.ok && typeof filesRes.data?.total === 'number' ? filesRes.data.total : 0,
      });
    } finally {
      setBriefingLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    void loadBriefing();
  }, [isOpen, loadBriefing]);

  useEffect(() => {
    setSummary(null);
    setSummaryOtp(null);
    setSummaryError(null);
  }, [activeThread?.threadId]);

  const copyText = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
    } catch {
      notify('Could not copy to clipboard.', 'error');
    }
  }, [notify]);

  const runSummarize = useCallback(async () => {
    if (!activeThread?.threadId) return;
    setSummaryLoading(true);
    setSummaryError(null);
    setSummary(null);
    setSummaryOtp(null);
    try {
      const res = await summarizeThreadWithQuanty(activeThread.threadId);
      if (res.detectedOtp) setSummaryOtp(res.detectedOtp);
      if (res.ok) setSummary(res);
      else setSummaryError(res.message);
    } finally {
      setSummaryLoading(false);
    }
  }, [activeThread?.threadId]);

  const saveDetectedEvent = useCallback(async (ev: QuantyDetectedEvent, idx: number) => {
    setSavingEventIdx(idx);
    try {
      const win = eventWindow(ev);
      const outcome = await callMcpTool('calendar_create_event', {
        title: ev.title,
        start: win.start,
        end: win.end,
        description: ev.dateHint ? `Suggested by Quanty: ${ev.dateHint}` : 'Added from QuantMail thread',
      });
      if (outcome.ok) {
        notify(`Saved "${ev.title}" to Calendar`, 'ok');
        void loadBriefing();
      } else {
        notify(outcome.message, 'error');
      }
    } finally {
      setSavingEventIdx(null);
    }
  }, [loadBriefing, notify]);

  const runSmartSearch = useCallback(async () => {
    const q = searchPrompt.trim();
    if (!q) return;
    setSearchLoading(true);
    setSearchError(null);
    setSearchResult(null);
    try {
      const res = await smartSearchWithQuanty(q);
      if (res.ok) setSearchResult(res);
      else setSearchError(res.message);
    } finally {
      setSearchLoading(false);
    }
  }, [searchPrompt]);

  const runDraft = useCallback(async () => {
    const prompt = draftPrompt.trim();
    if (!prompt) return;
    setDraftLoading(true);
    setDraftError(null);
    setDraftResult(null);
    try {
      const res = await assistDraftWithQuanty({
        mode: draftMode,
        subject: draftSubject.trim(),
        currentBody: prompt,
        customPrompt: prompt,
      });
      if (res.ok) setDraftResult({ subject: res.subject, body: res.body });
      else setDraftError(res.message);
    } finally {
      setDraftLoading(false);
    }
  }, [draftMode, draftPrompt, draftSubject]);

  const saveDraftMcp = useCallback(async () => {
    if (!draftResult) return;
    setDraftSaving(true);
    try {
      const outcome = await callMcpTool('mail_create_draft', {
        subject: draftResult.subject,
        body: draftResult.body,
      });
      if (outcome.ok) {
        notify('Saved draft via QuantMail MCP', 'ok');
      } else {
        notify(outcome.message, 'error');
      }
    } finally {
      setDraftSaving(false);
    }
  }, [draftResult, notify]);

  if (!isOpen) return null;

  const unreadCount = briefing ? briefing.threads.filter((t) => t.unread).length : 0;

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
        tabIndex={-1}
        className="qm-quanty-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Quanty Assistant"
      >
        <div className="qm-quanty-head">
          <span className="qm-quanty-badge" aria-hidden>
            <Sparkles size={16} />
          </span>
          <div className="qm-quanty-head-meta">
            <h2>Quanty Assistant</h2>
            <span>Connected via QuantMail MCP</span>
          </div>
          <button type="button" className="qm-quanty-icon-btn" onClick={onClose} aria-label="Close Quanty">
            <X size={18} aria-hidden />
          </button>
        </div>

        <div className="qm-quanty-tabs" role="tablist" aria-label="Quanty tools">
          <button type="button" role="tab" aria-selected={tab === 'briefing'} onClick={() => setTab('briefing')}>
            Briefing
          </button>
          {activeThread ? (
            <button type="button" role="tab" aria-selected={tab === 'thread'} onClick={() => setTab('thread')}>
              Thread AI
            </button>
          ) : null}
          <button type="button" role="tab" aria-selected={tab === 'search'} onClick={() => setTab('search')}>
            Search
          </button>
          <button type="button" role="tab" aria-selected={tab === 'draft'} onClick={() => setTab('draft')}>
            Draft
          </button>
        </div>

        <div className="qm-quanty-body">
          {tab === 'briefing' ? (
            <div className="qm-quanty-section">
              <div className="qm-quanty-section-head">
                <span>Live MCP Briefing</span>
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => void loadBriefing()}
                  disabled={briefingLoading}
                >
                  <RefreshCw size={13} className={briefingLoading ? 'qs-spin' : undefined} aria-hidden />
                  Refresh
                </button>
              </div>
              {briefingError ? (
                <div className="qm-quanty-error" role="alert">{briefingError}</div>
              ) : null}
              {briefingLoading && !briefing ? (
                <div className="qm-quanty-loading" role="status">
                  <Loader2 size={16} className="qs-spin" aria-hidden />
                  Running mail_search, calendar_list_events &amp; files_list…
                </div>
              ) : null}
              {briefing ? (
                <>
                  <div className="qm-quanty-stats">
                    <button type="button" className="qm-quanty-stat" onClick={() => { onNavigateModule('mail'); onClose(); }}>
                      <strong>{briefing.totalThreads}</strong>
                      <span>Inbox ({unreadCount} unread)</span>
                    </button>
                    <button type="button" className="qm-quanty-stat" onClick={() => { onNavigateModule('calendar'); onClose(); }}>
                      <strong>{briefing.totalEvents}</strong>
                      <span>Events (7d)</span>
                    </button>
                    <button type="button" className="qm-quanty-stat" onClick={() => { onNavigateModule('files'); onClose(); }}>
                      <strong>{briefing.totalFiles}</strong>
                      <span>Files</span>
                    </button>
                  </div>

                  <div className="qm-quanty-group">
                    <div className="qm-quanty-group-title">
                      <Mail size={13} aria-hidden /> Latest Inbox
                    </div>
                    {briefing.threads.length === 0 ? (
                      <div className="qm-quanty-empty">Inbox is empty.</div>
                    ) : (
                      briefing.threads.map((t) => (
                        <button
                          key={t.threadId}
                          type="button"
                          className={`qm-quanty-row${t.unread ? ' unread' : ''}`}
                          onClick={() => {
                            onOpenThread(t.threadId);
                            onClose();
                          }}
                        >
                          <span className="qm-quanty-row-title">{t.subject || '(no subject)'}</span>
                          <span className="qm-quanty-row-meta">{t.primarySender}</span>
                        </button>
                      ))
                    )}
                  </div>

                  <div className="qm-quanty-group">
                    <div className="qm-quanty-group-title">
                      <CalendarPlus size={13} aria-hidden /> Upcoming Events
                    </div>
                    {briefing.events.length === 0 ? (
                      <div className="qm-quanty-empty">No events in the next 7 days.</div>
                    ) : (
                      briefing.events.slice(0, 4).map((ev) => (
                        <button
                          key={`${ev.id}-${ev.occurrenceStart}`}
                          type="button"
                          className="qm-quanty-row"
                          onClick={() => {
                            onNavigateModule('calendar');
                            onClose();
                          }}
                        >
                          <span className="qm-quanty-row-title">{ev.title}</span>
                          <span className="qm-quanty-row-meta">
                            {fmtTime(ev.occurrenceStart)}{ev.location ? ` · ${ev.location}` : ''}
                          </span>
                        </button>
                      ))
                    )}
                  </div>

                  <div className="qm-quanty-group">
                    <div className="qm-quanty-group-title">
                      <FileText size={13} aria-hidden /> Recent Files
                    </div>
                    {briefing.files.length === 0 ? (
                      <div className="qm-quanty-empty">No attachments found.</div>
                    ) : (
                      briefing.files.map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          className="qm-quanty-row"
                          onClick={() => {
                            onNavigateModule('files');
                            onClose();
                          }}
                        >
                          <span className="qm-quanty-row-title">{f.filename}</span>
                          <span className="qm-quanty-row-meta">{f.kind} · {fmtBytes(f.sizeBytes)}</span>
                        </button>
                      ))
                    )}
                  </div>
                </>
              ) : null}
            </div>
          ) : null}

          {tab === 'thread' && activeThread ? (
            <div className="qm-quanty-section">
              <div className="qm-quanty-card">
                <div className="qm-quanty-row-meta">Active thread</div>
                <div className="qm-quanty-row-title">{activeThread.subject || '(no subject)'}</div>
                <button
                  type="button"
                  className="btn primary"
                  disabled={summaryLoading}
                  onClick={() => void runSummarize()}
                >
                  {summaryLoading ? <Loader2 size={14} className="qs-spin" aria-hidden /> : <Sparkles size={14} aria-hidden />}
                  Summarize Thread
                </button>
              </div>
              {summaryError ? <div className="qm-quanty-error" role="alert">{summaryError}</div> : null}
              {summaryOtp ? (
                <div className="qm-quanty-card">
                  <div className="qm-quanty-row-meta">Detected OTP</div>
                  <div className="qm-quanty-inline">
                    <code className="mono">{summaryOtp}</code>
                    <button type="button" className="btn sm" onClick={() => void copyText('otp', summaryOtp)}>
                      {copiedKey === 'otp' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                      {copiedKey === 'otp' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
              ) : null}
              {summary ? (
                <>
                  <div className="qm-quanty-card">
                    <div className="qm-quanty-group-title">Summary</div>
                    <ul className="qm-quanty-list">
                      {summary.summaryBullets.map((b, i) => <li key={i}>{b}</li>)}
                    </ul>
                  </div>
                  {summary.actionItems.length > 0 ? (
                    <div className="qm-quanty-card">
                      <div className="qm-quanty-group-title">Action items</div>
                      <ul className="qm-quanty-list">
                        {summary.actionItems.map((b, i) => <li key={i}>{b}</li>)}
                      </ul>
                    </div>
                  ) : null}
                  {summary.detectedEvents.length > 0 ? (
                    <div className="qm-quanty-card">
                      <div className="qm-quanty-group-title">Detected events</div>
                      {summary.detectedEvents.map((ev, i) => (
                        <div key={i} className="qm-quanty-event">
                          <div>
                            <div className="qm-quanty-row-title">{ev.title}</div>
                            <div className="qm-quanty-row-meta">{ev.dateHint || ev.startDate || 'Time suggested in email'}</div>
                          </div>
                          <button
                            type="button"
                            className="btn sm primary"
                            disabled={savingEventIdx === i}
                            onClick={() => void saveDetectedEvent(ev, i)}
                          >
                            {savingEventIdx === i ? <Loader2 size={13} className="qs-spin" aria-hidden /> : <CalendarPlus size={13} aria-hidden />}
                            Save to Calendar
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}

          {tab === 'search' ? (
            <div className="qm-quanty-section">
              <label className="qm-quanty-field">
                <span>Ask Quanty to find mail</span>
                <input
                  className="input"
                  value={searchPrompt}
                  onChange={(e) => setSearchPrompt(e.target.value)}
                  placeholder="e.g. budget PDFs from studio last week"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void runSmartSearch();
                    }
                  }}
                />
              </label>
              <button
                type="button"
                className="btn primary"
                disabled={searchLoading || !searchPrompt.trim()}
                onClick={() => void runSmartSearch()}
              >
                {searchLoading ? <Loader2 size={14} className="qs-spin" aria-hidden /> : <Search size={14} aria-hidden />}
                Build Smart Search
              </button>
              {searchError ? <div className="qm-quanty-error" role="alert">{searchError}</div> : null}
              {searchResult ? (
                <div className="qm-quanty-card">
                  <div className="qm-quanty-row-meta">Parsed query</div>
                  <div className="qm-quanty-row-title mono">{searchResult.query || searchPrompt}</div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => {
                      onNavigateModule('mail');
                      onApplySearch(searchResult.query || searchPrompt.trim());
                      onClose();
                    }}
                  >
                    Apply in Inbox
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {tab === 'draft' ? (
            <div className="qm-quanty-section">
              <div className="qm-quanty-pills" role="group" aria-label="Tone">
                {DRAFT_MODES.map((m) => (
                  <button
                    key={m.value}
                    type="button"
                    className={`qm-quanty-pill${draftMode === m.value ? ' active' : ''}`}
                    aria-pressed={draftMode === m.value}
                    onClick={() => setDraftMode(m.value)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              <label className="qm-quanty-field">
                <span>Subject (optional)</span>
                <input
                  className="input"
                  value={draftSubject}
                  onChange={(e) => setDraftSubject(e.target.value)}
                  placeholder="Quick follow-up"
                />
              </label>
              <label className="qm-quanty-field">
                <span>What should Quanty write?</span>
                <textarea
                  className="textarea"
                  rows={3}
                  value={draftPrompt}
                  onChange={(e) => setDraftPrompt(e.target.value)}
                  placeholder="Thank Aarav for the v5 Obsidian kit and confirm tomorrow's 11 AM review."
                />
              </label>
              <button
                type="button"
                className="btn primary"
                disabled={draftLoading || !draftPrompt.trim()}
                onClick={() => void runDraft()}
              >
                {draftLoading ? <Loader2 size={14} className="qs-spin" aria-hidden /> : <Wand2 size={14} aria-hidden />}
                Generate Draft
              </button>
              {draftError ? <div className="qm-quanty-error" role="alert">{draftError}</div> : null}
              {draftResult ? (
                <div className="qm-quanty-card">
                  <div className="qm-quanty-row-title">{draftResult.subject || '(no subject)'}</div>
                  <div className="qm-quanty-pre">{draftResult.body}</div>
                  <div className="qm-quanty-inline">
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => {
                        onOpenCompose({ subject: draftResult.subject, body: draftResult.body });
                        onClose();
                      }}
                    >
                      <Send size={13} aria-hidden />
                      Open in Compose
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={draftSaving}
                      onClick={() => void saveDraftMcp()}
                    >
                      {draftSaving ? <Loader2 size={13} className="qs-spin" aria-hidden /> : <Mail size={13} aria-hidden />}
                      Save Draft via MCP
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="qm-quanty-foot">
          <button
            type="button"
            className="btn"
            onClick={() => {
              onClose();
              onOpenMcpSettings();
            }}
          >
            <Sparkles size={14} aria-hidden />
            Quanty &amp; MCP Setup
          </button>
          <a
            href="https://quanty.quantrinity.in/"
            target="_blank"
            rel="noopener noreferrer"
            className="btn ghost"
          >
            Open Quanty
            <ExternalLink size={13} aria-hidden />
          </a>
        </div>
      </div>
    </div>
  );
}
