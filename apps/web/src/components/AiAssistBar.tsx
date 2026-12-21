'use client';

import {
  AlertTriangle,
  CalendarPlus,
  Check,
  Copy,
  ListChecks,
  Loader2,
  RefreshCw,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  assistDraftWithQuanty,
  summarizeThreadWithQuanty,
  type DraftAssistInput,
  type DraftAssistMode,
  type QuantyDetectedEvent,
  type QuantyDraftAssistResult,
  type QuantyThreadSummaryResult,
} from '@/lib/api-ai';

const QUOTA_BANNER_TEXT = 'Quanty AI daily limit reached — try again after reset.';
const UNAVAILABLE_BANNER_TEXT = 'Quanty AI is temporarily unavailable.';

const styles: Record<string, CSSProperties> = {
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    padding: 12,
    borderRadius: 12,
    border: '1px solid var(--border, #232836)',
    background: 'var(--card, #151923)',
    color: 'var(--text, #F3F4F6)',
    boxSizing: 'border-box',
    maxWidth: '100%',
  },
  row: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  primaryButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 40,
    padding: '0 14px',
    borderRadius: 10,
    border: '1px solid transparent',
    background: 'var(--accent, #3B82F6)',
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: 600,
    lineHeight: 1.2,
    cursor: 'pointer',
  },
  ghostButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 36,
    padding: '0 10px',
    borderRadius: 9,
    border: '1px solid var(--border, #232836)',
    background: 'var(--card-raised, #191E2A)',
    color: 'var(--text, #F3F4F6)',
    fontSize: 12,
    fontWeight: 600,
    lineHeight: 1.2,
    cursor: 'pointer',
  },
  otpPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    padding: '0 10px',
    borderRadius: 999,
    border: '1px solid var(--ok, #34D399)',
    background: 'var(--ok-soft, rgba(52, 211, 153, 0.14))',
    color: 'var(--text, #F3F4F6)',
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    maxWidth: '100%',
  },
  otpLabel: {
    color: 'var(--muted, #9CA3AF)',
    fontWeight: 700,
    letterSpacing: '0.04em',
    fontSize: 10,
  },
  otpCode: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 14,
    letterSpacing: '0.06em',
  },
  banner: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 8,
    padding: '9px 10px',
    borderRadius: 9,
    border: '1px solid var(--border, #232836)',
    fontSize: 12,
    lineHeight: 1.4,
  },
  warnBanner: {
    borderColor: 'var(--warn, #FBBF24)',
    background: 'var(--warn-soft, rgba(251, 191, 36, 0.14))',
    color: 'var(--text, #F3F4F6)',
  },
  errorBanner: {
    borderColor: 'var(--danger, #F87171)',
    background: 'var(--danger-soft, rgba(248, 113, 113, 0.14))',
    color: 'var(--text, #F3F4F6)',
  },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    minWidth: 0,
  },
  sectionTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    margin: 0,
    fontSize: 11,
    fontWeight: 700,
    textTransform: 'uppercase',
    letterSpacing: '0.05em',
    color: 'var(--muted, #9CA3AF)',
  },
  list: {
    margin: 0,
    paddingLeft: 18,
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    fontSize: 13,
    lineHeight: 1.45,
    overflowWrap: 'anywhere',
  },
  plainList: {
    margin: 0,
    paddingLeft: 0,
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    fontSize: 13,
    lineHeight: 1.45,
    overflowWrap: 'anywhere',
  },
  eventRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    padding: '8px 10px',
    borderRadius: 9,
    border: '1px solid var(--border, #232836)',
    background: 'var(--card-raised, #191E2A)',
  },
  mutedSmall: {
    color: 'var(--muted, #9CA3AF)',
    fontSize: 12,
  },
  toolbar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    padding: '5px 8px',
    borderRadius: 10,
    border: '1px solid var(--border, #232836)',
    background: 'var(--card-raised, #191E2A)',
    color: 'var(--text, #F3F4F6)',
    boxSizing: 'border-box',
    maxWidth: '100%',
  },
  toolbarLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    fontSize: 12,
    fontWeight: 700,
    color: 'var(--text, #F3F4F6)',
    marginRight: 2,
  },
  toneButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minHeight: 30,
    padding: '0 9px',
    borderRadius: 999,
    border: '1px solid var(--border, #232836)',
    background: 'var(--card, #151923)',
    color: 'var(--text, #F3F4F6)',
    fontSize: 11.5,
    fontWeight: 600,
    lineHeight: 1.2,
    cursor: 'pointer',
  },
  customRow: {
    display: 'flex',
    width: '100%',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    paddingTop: 4,
  },
  input: {
    flex: '1 1 120px',
    minWidth: 0,
    minHeight: 36,
    padding: '0 10px',
    borderRadius: 8,
    border: '1px solid var(--border, #232836)',
    background: 'var(--card, #151923)',
    color: 'var(--text, #F3F4F6)',
    fontSize: 12,
    boxSizing: 'border-box',
  },
  preview: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    padding: 10,
    borderRadius: 10,
    border: '1px solid var(--accent-line, rgba(59, 130, 246, 0.45))',
    background: 'var(--accent-soft, rgba(59, 130, 246, 0.16))',
    color: 'var(--text, #F3F4F6)',
    maxWidth: '100%',
    boxSizing: 'border-box',
  },
  previewSubject: {
    fontSize: 12,
    fontWeight: 600,
    overflowWrap: 'anywhere',
  },
  previewBody: {
    margin: 0,
    padding: 10,
    borderRadius: 8,
    border: '1px solid var(--border, #232836)',
    background: 'var(--card, #151923)',
    color: 'var(--text, #F3F4F6)',
    fontFamily: 'inherit',
    fontSize: 13,
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    maxHeight: 240,
    overflowY: 'auto',
  },
  srOnly: {
    position: 'absolute',
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    border: 0,
  },
};

function disabledStyle(disabled: boolean, base: CSSProperties): CSSProperties {
  if (!disabled) return base;
  return { ...base, opacity: 0.55, cursor: 'not-allowed' };
}

/* -------------------------------------------------------------------------- */
/* Thread summary card                                                        */
/* -------------------------------------------------------------------------- */

export interface ThreadSummaryCardProps {
  threadId: string;
  onAddToCalendar?: (event: { title: string; dateHint: string; startDate?: string }) => void;
}

export function ThreadSummaryCard({ threadId, onAddToCalendar }: ThreadSummaryCardProps) {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<QuantyThreadSummaryResult | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [otpCopied, setOtpCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [addedIndexes, setAddedIndexes] = useState<number[]>([]);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setLoading(false);
    setResult(null);
    setRequestError(null);
    setOtpCopied(false);
    setCopyError(null);
    setAddedIndexes([]);
  }, [threadId]);

  useEffect(() => {
    return () => {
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
    (event: QuantyDetectedEvent, index: number) => {
      const payload: { title: string; dateHint: string; startDate?: string } = {
        title: event.title,
        dateHint: event.dateHint,
      };
      if (event.startDate) payload.startDate = event.startDate;
      if (onAddToCalendar) {
        onAddToCalendar(payload);
      } else if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('quantmail:add-to-calendar', { detail: payload }));
      }
      setAddedIndexes((prev) => (prev.includes(index) ? prev : [...prev, index]));
    },
    [onAddToCalendar],
  );

  const failure = result && !result.ok ? result : null;
  const quotaLimited = failure?.code === 'AI_QUOTA_EXCEEDED';
  const otp = result?.detectedOtp ?? null;

  return (
    <section className="qm-ai-card" style={styles.card} aria-label="Quanty thread summary">
      <div style={styles.row}>
        <button
          type="button"
          className="qm-ai-primary"
          onClick={() => void runSummarize()}
          disabled={loading}
          aria-busy={loading}
          style={disabledStyle(loading, styles.primaryButton)}
        >
          {loading ? <Loader2 size={16} aria-hidden="true" /> : <Sparkles size={16} aria-hidden="true" />}
          <span>{loading ? 'Summarizing…' : 'Summarize with Quanty'}</span>
        </button>

        {result && !loading ? (
          <button
            type="button"
            className="qm-ai-ghost"
            onClick={() => void runSummarize()}
            aria-label="Refresh Quanty summary"
            style={styles.ghostButton}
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
            style={styles.otpPill}
          >
            <span style={styles.otpLabel}>OTP</span>
            <strong style={styles.otpCode}>{otp}</strong>
            {otpCopied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            <span>{otpCopied ? 'Copied' : 'Copy'}</span>
          </button>
        ) : null}
      </div>

      <span role="status" aria-live="polite" style={styles.srOnly}>
        {loading
          ? 'Quanty is summarizing the thread.'
          : otpCopied
            ? 'One-time code copied to clipboard.'
            : copyError
              ? copyError
              : ''}
      </span>

      {copyError ? (
        <div role="status" style={{ ...styles.banner, ...styles.errorBanner }}>
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{copyError}</span>
        </div>
      ) : null}

      {failure ? (
        <div
          role="status"
          style={{ ...styles.banner, ...(quotaLimited ? styles.warnBanner : styles.errorBanner) }}
        >
          <AlertTriangle size={15} aria-hidden="true" />
          <span>
            {quotaLimited ? QUOTA_BANNER_TEXT : failure.message?.trim() || UNAVAILABLE_BANNER_TEXT}
          </span>
        </div>
      ) : null}

      {requestError && !failure ? (
        <div role="alert" style={{ ...styles.banner, ...styles.errorBanner }}>
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{requestError}</span>
        </div>
      ) : null}

      {result?.ok ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {result.summaryBullets.length > 0 ? (
            <div style={styles.section}>
              <h4 style={styles.sectionTitle}>
                <Sparkles size={13} aria-hidden="true" />
                Summary
              </h4>
              <ul style={styles.list}>
                {result.summaryBullets.map((bullet, index) => (
                  <li key={`summary-${index}`}>{bullet}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {result.actionItems.length > 0 ? (
            <div style={styles.section}>
              <h4 style={styles.sectionTitle}>
                <ListChecks size={13} aria-hidden="true" />
                Action items
              </h4>
              <ul style={styles.plainList}>
                {result.actionItems.map((item, index) => (
                  <li key={`action-${index}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                    <Check
                      size={14}
                      aria-hidden="true"
                      style={{ marginTop: 3, flexShrink: 0, color: 'var(--ok, #34D399)' }}
                    />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {result.detectedEvents.length > 0 ? (
            <div style={styles.section}>
              <h4 style={styles.sectionTitle}>
                <CalendarPlus size={13} aria-hidden="true" />
                Detected events
              </h4>
              <ul style={styles.plainList}>
                {result.detectedEvents.map((event, index) => {
                  const added = addedIndexes.includes(index);
                  return (
                    <li key={`event-${index}`} style={styles.eventRow}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                        <span style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{event.title}</span>
                        {event.dateHint ? <span style={styles.mutedSmall}>{event.dateHint}</span> : null}
                      </div>
                      <button
                        type="button"
                        className="qm-ai-ghost"
                        onClick={() => addToCalendar(event, index)}
                        aria-label={added ? `${event.title} added to calendar` : `Add ${event.title} to calendar`}
                        style={styles.ghostButton}
                      >
                        {added ? <Check size={14} aria-hidden="true" /> : <CalendarPlus size={14} aria-hidden="true" />}
                        <span>{added ? 'Added' : 'Add to Calendar'}</span>
                      </button>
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

  const loading = busyAction !== null;
  const canRun = body.trim().length > 0;

  const run = useCallback(
    async (mode: DraftAssistMode, actionKey: string, custom?: string) => {
      if (loading || !canRun) return;
      setBusyAction(actionKey);
      setApplied(false);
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
  }, []);

  const failure = result && !result.ok ? result : null;
  const quotaLimited = failure?.code === 'AI_QUOTA_EXCEEDED';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxWidth: '100%' }}>
      <div className="qm-ai-toolbar" style={styles.toolbar} role="toolbar" aria-label="Quanty AI writing tools">
        <span className="qm-ai-toolbar-label" style={styles.toolbarLabel}>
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
              style={disabledStyle(disabled, styles.toneButton)}
            >
              {active ? <Loader2 size={14} aria-hidden="true" /> : null}
              <span>{label}</span>
            </button>
          );
        })}

        <button
          type="button"
          className="qm-ai-tone"
          onClick={() => setCustomOpen((open) => !open)}
          aria-expanded={customOpen}
          aria-label="Toggle custom Quanty instruction"
          style={{
            ...styles.toneButton,
            ...(customOpen
              ? { borderColor: 'var(--accent-line, rgba(59, 130, 246, 0.45))', background: 'var(--accent-soft, rgba(59, 130, 246, 0.16))' }
              : {}),
          }}
        >
          <Wand2 size={12} aria-hidden="true" />
          <span>Custom</span>
        </button>

        <span className="qm-ai-status qm-ai-status-desktop" role="status" aria-live="polite" style={{ ...styles.mutedSmall, marginLeft: 'auto', fontSize: 11.5 }}>
          {loading ? 'Quanty is writing…' : applied ? 'Applied' : !canRun ? 'Start typing to use Quanty' : ''}
        </span>
      </div>

      {customOpen ? (
        <div className="qm-ai-custom-row" style={styles.customRow}>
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
            style={styles.input}
            autoFocus
          />
          <button
            type="button"
            className="qm-ai-ghost"
            onClick={() => void run('formal', 'custom', customPrompt)}
            disabled={!canRun || loading || customPrompt.trim().length === 0}
            aria-label="Run custom Quanty instruction"
            style={disabledStyle(!canRun || loading || customPrompt.trim().length === 0, styles.ghostButton)}
          >
            {busyAction === 'custom' ? <Loader2 size={13} aria-hidden="true" /> : <Wand2 size={13} aria-hidden="true" />}
            <span>Run</span>
          </button>
        </div>
      ) : null}

      {failure ? (
        <div
          role="status"
          style={{ ...styles.banner, ...(quotaLimited ? styles.warnBanner : styles.errorBanner) }}
        >
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{quotaLimited ? QUOTA_BANNER_TEXT : failure.message?.trim() || UNAVAILABLE_BANNER_TEXT}</span>
        </div>
      ) : null}

      {result?.ok ? (
        <div style={styles.preview} role="region" aria-label="Quanty draft suggestion">
          <div style={styles.row}>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <Wand2 size={13} aria-hidden="true" />
              Quanty suggestion
            </strong>
            <div style={{ ...styles.row, marginLeft: 'auto' }}>
              <button type="button" className="qm-ai-primary" onClick={applyResult} disabled={loading} style={disabledStyle(loading, styles.primaryButton)}>
                <Check size={15} aria-hidden="true" />
                <span>Apply</span>
              </button>
              <button type="button" className="qm-ai-ghost" onClick={discardResult} disabled={loading} style={disabledStyle(loading, styles.ghostButton)}>
                <X size={15} aria-hidden="true" />
                <span>Discard</span>
              </button>
            </div>
          </div>
          {result.subject !== subject ? (
            <div style={styles.previewSubject}>Subject: {result.subject}</div>
          ) : null}
          <pre style={styles.previewBody}>{result.body}</pre>
        </div>
      ) : null}
    </div>
  );
}
