'use client';

import {
  AlertTriangle,
  CalendarPlus,
  Check,
  Copy,
  ListChecks,
  Loader2,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  assistDraftWithQuanty,
  summarizeThreadWithQuanty,
  type DraftAssistInput,
  type DraftAssistMode,
  type QuantyDetectedEvent,
  type QuantyDraftAssistResult,
  type QuantyThreadSummaryResult,
} from '@/lib/api-ai';
import { isSuggestionStale, suggestionCopyText, type DraftSnapshot } from '@/lib/quanty-preview';

const QUOTA_BANNER_TEXT = 'Quanty AI daily limit reached — try again after reset.';
const UNAVAILABLE_BANNER_TEXT = 'Quanty AI is temporarily unavailable.';

/* -------------------------------------------------------------------------- */
/* Thread summary card                                                        */
/* -------------------------------------------------------------------------- */

export interface ThreadSummaryCardProps {
  threadId: string;
  onAskQuanty?: () => void;
  /**
   * Opens the host's confirm step and resolves `true` only once the event is saved. A resolved
   * `false`, a rejection or a cancel leaves the row as `Add to Calendar`. Without a handler the
   * button is not shown, because nothing could save the event.
   */
  onAddToCalendar?: (event: { title: string; dateHint: string; startDate?: string }) => Promise<boolean>;
}

export function ThreadSummaryCard({ threadId, onAskQuanty, onAddToCalendar }: ThreadSummaryCardProps) {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<QuantyThreadSummaryResult | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [otpCopied, setOtpCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [addedIndexes, setAddedIndexes] = useState<number[]>([]);
  const [pendingIndex, setPendingIndex] = useState<number | null>(null);
  const alive = useRef(true);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setLoading(false);
    setResult(null);
    setRequestError(null);
    setOtpCopied(false);
    setCopyError(null);
    setAddedIndexes([]);
    setPendingIndex(null);
  }, [threadId]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, []);

  const runSummarize = useCallback(async () => {
    if (loading) return;
    setLoading(true);
    setRequestError(null);
    setOtpCopied(false);
    setCopyError(null);
    setAddedIndexes([]);
    setPendingIndex(null);
    try {
      const next = await summarizeThreadWithQuanty(threadId);
      setResult(next);
    } catch (cause) {
      setRequestError(cause instanceof Error && cause.message ? cause.message : UNAVAILABLE_BANNER_TEXT);
    } finally {
      setLoading(false);
    }
  }, [loading, threadId]);

  const copyOtp = useCallback(async (otp: string) => {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(otp);
      setOtpCopied(true);
      setCopyError(null);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setOtpCopied(false), 2000);
    } catch {
      setOtpCopied(false);
      setCopyError('Copy failed — select the code and copy it manually.');
    }
  }, []);

  const addToCalendar = useCallback(
    async (event: QuantyDetectedEvent, index: number) => {
      if (!onAddToCalendar || pendingIndex !== null) return;
      const payload: { title: string; dateHint: string; startDate?: string } = {
        title: event.title,
        dateHint: event.dateHint,
      };
      if (event.startDate) payload.startDate = event.startDate;
      setPendingIndex(index);
      let saved = false;
      try {
        saved = (await onAddToCalendar(payload)) === true;
      } catch {
        saved = false;
      }
      if (!alive.current) return;
      setPendingIndex(null);
      if (saved) setAddedIndexes((prev) => (prev.includes(index) ? prev : [...prev, index]));
    },
    [onAddToCalendar, pendingIndex],
  );

  const failure = result && !result.ok ? result : null;
  const quotaLimited = failure?.code === 'AI_QUOTA_EXCEEDED';
  const otp = result?.detectedOtp ?? null;

  return (
    <section className="qm-ai-card" aria-label="Quanty thread summary">
      <div className="qm-ai-head">
        <button
          type="button"
          className="qm-ai-primary"
          onClick={() => void runSummarize()}
          disabled={loading}
          aria-busy={loading}
          aria-label="Summarize with Quanty"
        >
          {loading ? (
            <Loader2 size={15} aria-hidden="true" className="qm-ai-spin" />
          ) : (
            <Sparkles size={15} aria-hidden="true" />
          )}
          <span>{loading ? 'Summarizing…' : result?.ok ? 'Summarized' : 'Summarize'}</span>
        </button>

        {onAskQuanty ? (
          <button
            type="button"
            className="qm-ai-ghost"
            onClick={onAskQuanty}
            aria-label="Ask Quanty"
          >
            <MessageSquare size={14} aria-hidden="true" />
            <span>Ask Quanty</span>
          </button>
        ) : null}

        {result && !loading ? (
          <button
            type="button"
            className="qm-ai-ghost"
            onClick={() => void runSummarize()}
            aria-label="Refresh Quanty summary"
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        ) : null}

        {otp ? (
          <button
            type="button"
            className="qm-ai-otp"
            onClick={() => void copyOtp(otp)}
            aria-label={`Copy one-time code ${otp}`}
          >
            <span className="qm-ai-otp-label">OTP</span>
            <strong className="qm-ai-otp-code">{otp}</strong>
            {otpCopied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            <span>{otpCopied ? 'Copied' : 'Copy'}</span>
          </button>
        ) : null}
      </div>

      <span role="status" aria-live="polite" className="sr-only">
        {loading
          ? 'Quanty is summarizing the thread.'
          : otpCopied
            ? 'One-time code copied to clipboard.'
            : copyError
              ? copyError
              : ''}
      </span>

      {copyError ? (
        <div role="status" className="qm-ai-banner qm-ai-banner-error">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{copyError}</span>
        </div>
      ) : null}

      {failure ? (
        <div
          role="status"
          className={quotaLimited ? 'qm-ai-banner qm-ai-banner-warn' : 'qm-ai-banner qm-ai-banner-error'}
        >
          <AlertTriangle size={15} aria-hidden="true" />
          <span>
            {quotaLimited ? QUOTA_BANNER_TEXT : failure.message?.trim() || UNAVAILABLE_BANNER_TEXT}
          </span>
        </div>
      ) : null}

      {requestError && !failure ? (
        <div role="alert" className="qm-ai-banner qm-ai-banner-error">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{requestError}</span>
        </div>
      ) : null}

      {result?.ok ? (
        <div className="qm-ai-sections">
          {result.summaryBullets.length > 0 ? (
            <div className="qm-ai-section">
              <h4 className="qm-ai-section-title">
                <Sparkles size={13} aria-hidden="true" />
                Summary
              </h4>
              <ul className="qm-ai-list">
                {result.summaryBullets.map((bullet, index) => (
                  <li key={`summary-${index}`}>{bullet}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {result.actionItems.length > 0 ? (
            <div className="qm-ai-section">
              <h4 className="qm-ai-section-title">
                <ListChecks size={13} aria-hidden="true" />
                Action items
              </h4>
              <ul className="qm-ai-plain-list">
                {result.actionItems.map((item, index) => (
                  <li key={`action-${index}`} className="qm-ai-action-item">
                    <Check size={14} aria-hidden="true" className="qm-ai-check" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {result.detectedEvents.length > 0 ? (
            <div className="qm-ai-section">
              <h4 className="qm-ai-section-title">
                <CalendarPlus size={13} aria-hidden="true" />
                Detected events
              </h4>
              <ul className="qm-ai-plain-list">
                {result.detectedEvents.map((event, index) => {
                  const added = addedIndexes.includes(index);
                  const pending = pendingIndex === index;
                  return (
                    <li key={`event-${index}`} className="qm-ai-event-row">
                      <div className="qm-ai-event-meta">
                        <span className="qm-ai-event-title">{event.title}</span>
                        {event.dateHint ? <span className="qm-ai-muted-small">{event.dateHint}</span> : null}
                      </div>
                      {onAddToCalendar ? (
                        <button
                          type="button"
                          className="qm-ai-ghost"
                          onClick={() => void addToCalendar(event, index)}
                          disabled={added || pendingIndex !== null}
                          aria-busy={pending}
                          aria-label={
                            added
                              ? `${event.title} added to calendar`
                              : pending
                                ? `Adding ${event.title} to calendar`
                                : `Add ${event.title} to calendar`
                          }
                        >
                          {pending ? (
                            <Loader2 size={14} aria-hidden="true" className="qm-ai-spin" />
                          ) : added ? (
                            <Check size={14} aria-hidden="true" />
                          ) : (
                            <CalendarPlus size={14} aria-hidden="true" />
                          )}
                          <span>{added ? 'Added' : pending ? 'Adding\u2026' : 'Add to Calendar'}</span>
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* Compose toolbar                                                            */
/* -------------------------------------------------------------------------- */

export interface ComposeQuantyBarProps {
  subject: string;
  body: string;
  onApply: (next: { subject: string; body: string }) => void;
  replyContext?: string;
}

const TONE_MODES: ReadonlyArray<{ mode: DraftAssistMode; label: string }> = [
  { mode: 'formal', label: 'Formal' },
  { mode: 'concise', label: 'Concise' },
  { mode: 'friendly', label: 'Friendly' },
  { mode: 'hinglish', label: 'Hinglish' },
];

export function ComposeQuantyBar({ subject, body, onApply, replyContext }: ComposeQuantyBarProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customPrompt, setCustomPrompt] = useState('');
  const [result, setResult] = useState<QuantyDraftAssistResult | null>(null);
  const [applied, setApplied] = useState(false);
  /** Subject and body as they were when the current suggestion was requested. */
  const [requested, setRequested] = useState<DraftSnapshot | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const loading = busyAction !== null;
  const canRun = body.trim().length > 0;
  // Edits made while Quanty was writing would be replaced by Apply, so the preview says so first.
  const stale = Boolean(result?.ok && requested && isSuggestionStale(requested, { subject, body }));

  const run = useCallback(
    async (mode: DraftAssistMode, actionKey: string, custom?: string) => {
      if (loading || !canRun) return;
      setBusyAction(actionKey);
      setApplied(false);
      setCopyState('idle');
      setRequested({ subject: subject ?? '', body });
      try {
        const input: DraftAssistInput = {
          mode,
          subject: subject ?? '',
          currentBody: body,
        };
        const instruction = custom?.trim();
        if (instruction) input.customPrompt = instruction;
        if (replyContext && replyContext.trim()) input.replyContext = replyContext;
        const next = await assistDraftWithQuanty(input);
        setResult(next);
      } catch {
        setResult({
          ok: false,
          code: 'AI_UNAVAILABLE',
          message: UNAVAILABLE_BANNER_TEXT,
          retryAfter: null,
        });
      } finally {
        setBusyAction(null);
      }
    },
    [body, canRun, loading, replyContext, subject],
  );

  const applyResult = useCallback(() => {
    if (!result?.ok) return;
    onApply({ subject: result.subject, body: result.body });
    setResult(null);
    setApplied(true);
  }, [onApply, result]);

  const discardResult = useCallback(() => {
    setResult(null);
    setApplied(false);
    setCopyState('idle');
  }, []);

  const copyResult = useCallback(async () => {
    if (!result?.ok) return;
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(suggestionCopyText(result, subject));
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopyState('idle'), 2000);
  }, [result, subject]);

  const failure = result && !result.ok ? result : null;
  const quotaLimited = failure?.code === 'AI_QUOTA_EXCEEDED';

  return (
    <div className="qm-ai-bar">
      <div className="qm-ai-toolbar" role="toolbar" aria-label="Quanty AI writing tools">
        <span className="qm-ai-toolbar-label">
          <Sparkles size={14} aria-hidden="true" />
          Quanty
        </span>

        {TONE_MODES.map(({ mode, label }) => {
          const disabled = !canRun || loading;
          const active = busyAction === mode;
          return (
            <button
              key={mode}
              type="button"
              className="qm-ai-tone"
              onClick={() => void run(mode, mode)}
              disabled={disabled}
              aria-label={`Rewrite draft: ${label}`}
              aria-busy={active}
            >
              {active ? <Loader2 size={14} aria-hidden="true" className="qm-ai-spin" /> : null}
              <span>{label}</span>
            </button>
          );
        })}

        <button
          type="button"
          className={`qm-ai-tone${customOpen ? ' is-active' : ''}`}
          onClick={() => setCustomOpen((open) => !open)}
          aria-expanded={customOpen}
          aria-label="Toggle custom Quanty instruction"
        >
          <Wand2 size={12} aria-hidden="true" />
          <span>Custom</span>
        </button>

        <span className="qm-ai-status qm-ai-status-desktop" role="status" aria-live="polite">
          {loading ? 'Quanty is writing…' : applied ? 'Applied' : !canRun ? 'Start typing to use Quanty' : ''}
        </span>
      </div>

      {customOpen ? (
        <div className="qm-ai-custom-row">
          <input
            type="text"
            className="qm-ai-input"
            value={customPrompt}
            onChange={(event) => setCustomPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                if (customPrompt.trim() && canRun && !loading) {
                  void run('formal', 'custom', customPrompt);
                }
              }
            }}
            maxLength={1000}
            placeholder="Ask Quanty how to rewrite…"
            aria-label="Custom instruction for Quanty"
            disabled={!canRun || loading}
            autoFocus
          />
          <button
            type="button"
            className="qm-ai-ghost"
            onClick={() => void run('formal', 'custom', customPrompt)}
            disabled={!canRun || loading || customPrompt.trim().length === 0}
            aria-label="Run custom Quanty instruction"
          >
            {busyAction === 'custom' ? (
              <Loader2 size={13} aria-hidden="true" className="qm-ai-spin" />
            ) : (
              <Wand2 size={13} aria-hidden="true" />
            )}
            <span>Run</span>
          </button>
        </div>
      ) : null}

      {failure ? (
        <div
          role="status"
          className={quotaLimited ? 'qm-ai-banner qm-ai-banner-warn' : 'qm-ai-banner qm-ai-banner-error'}
        >
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{quotaLimited ? QUOTA_BANNER_TEXT : failure.message?.trim() || UNAVAILABLE_BANNER_TEXT}</span>
        </div>
      ) : null}

      {result?.ok ? (
        <div className="qm-ai-preview" role="region" aria-label="Quanty draft suggestion">
          <div className="qm-ai-preview-head">
            <strong className="qm-ai-preview-title">
              <Wand2 size={13} aria-hidden="true" />
              Quanty suggestion
            </strong>
            <div className="qm-ai-preview-actions">
              <button
                type="button"
                className="qm-ai-primary"
                onClick={applyResult}
                disabled={loading}
                aria-describedby={stale ? 'qm-ai-preview-stale' : undefined}
              >
                <Check size={15} aria-hidden="true" />
                <span>{stale ? 'Apply anyway' : 'Apply'}</span>
              </button>
              <button
                type="button"
                className="qm-ai-ghost"
                onClick={() => void copyResult()}
                disabled={loading}
                aria-label="Copy Quanty suggestion"
              >
                <Copy size={15} aria-hidden="true" />
                <span>{copyState === 'copied' ? 'Copied' : 'Copy'}</span>
              </button>
              <button type="button" className="qm-ai-ghost" onClick={discardResult} disabled={loading}>
                <X size={15} aria-hidden="true" />
                <span>Discard</span>
              </button>
            </div>
          </div>
          <span className="sr-only" role="status" aria-live="polite">
            {copyState === 'copied' ? 'Suggestion copied' : copyState === 'failed' ? 'Copy failed. Select the text and copy it manually.' : ''}
          </span>
          {copyState === 'failed' ? (
            <div className="qm-ai-banner qm-ai-banner-error">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>Copy failed. Select the text and copy it manually.</span>
            </div>
          ) : null}
          {stale ? (
            <div id="qm-ai-preview-stale" className="qm-ai-banner qm-ai-banner-warn">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>You edited the draft while Quanty was writing. Apply replaces those edits.</span>
            </div>
          ) : null}
          {result.subject !== subject ? (
            <div className="qm-ai-preview-subject">Subject: {result.subject}</div>
          ) : null}
          <pre className="qm-ai-preview-body">{result.body}</pre>
        </div>
      ) : null}
    </div>
  );
}
