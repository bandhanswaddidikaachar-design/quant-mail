/**
 * Durable Undo Send queue (pure logic, no React Native imports so it can be unit tested).
 *
 * The composer hands an accepted send (a server job id inside its undo window, or a scheduled
 * send) to this queue and closes. The queue owns the countdown, the Undo call, the confirmation
 * poll after the window, draft cleanup and draft restoration, so none of it depends on a screen
 * staying mounted. Entries are persisted (text only, never attachment bytes) so a cold start can
 * resume the countdown or offer to reopen a failed or unsent message.
 */
import type { DraftInput } from './compose-drafts';

export type UndoKind = 'send' | 'scheduled';
export type UndoPhase = 'pending' | 'dispatching' | 'undoing' | 'unsent' | 'failed' | 'confirming';
export type UndoTone = 'info' | 'warn' | 'error';

/** Mirrors `SendJobState` in api-compose.ts (kept local so this file has no runtime imports). */
export interface UndoJobState {
  status: 'SCHEDULED' | 'SENT' | 'CANCELLED' | 'FAILED';
  error?: string;
}

/** Window after the server's sendAt before the confirmation poll starts (dispatch lag). */
export const UNDO_DISPATCH_GRACE_MS = 1200;
/** How long the "Scheduled for ..." snackbar offers Undo. */
export const UNDO_SCHEDULED_TOAST_MS = 6000;
/** Lifetime of a transient notice such as "Message sent". */
export const UNDO_NOTICE_MS = 3500;
const DEFAULT_WINDOW_SECONDS = 5;
/** The server accepts 1..60 s; anything further out is a clock-skew artifact. */
const MAX_WINDOW_MS = 61_000;
const STORE_VERSION = 1;

export interface UndoSendHandoff {
  /** Server job id from POST /v1/mail/send. */
  jobId: string;
  kind: UndoKind;
  /** Server `sendAt` (ISO). For `scheduled` it is the delivery time shown to the user. */
  sendAt?: string | null;
  /** The value that was put on the wire; used when `sendAt` is missing or unusable. */
  undoSeconds?: number;
  /** Server draft created by autosave, if any. Reused on Undo and deleted once the send is final. */
  draftId?: string | null;
  /** Exact content that was sent (markdown body, with staged attachments). */
  draft: DraftInput;
}

export interface UndoSendEntryView {
  id: string;
  kind: UndoKind;
  phase: UndoPhase;
  dueAtMs: number;
  windowMs: number;
  subject: string;
  to: string[];
  sendAt?: string;
  /** Formatted delivery time for scheduled sends. */
  scheduledLabel?: string;
  /** Status or error text that replaces the default line for this phase. */
  message?: string;
  tone: UndoTone;
  /** Cold start lost the attachment bytes: the server draft copy must be checked. */
  attachmentsUnverified: boolean;
  /** A draft restore or save is in flight. */
  busy: boolean;
}

export interface UndoNotice {
  id: number;
  text: string;
  tone: UndoTone;
}

export interface UndoSendState {
  entries: UndoSendEntryView[];
  notice: UndoNotice | null;
}

export type UndoResult =
  | { status: 'restored'; draftId: string; checkAttachments: boolean }
  | { status: 'too_late' }
  | { status: 'error'; message: string }
  | { status: 'ignored' };

export interface UndoSendStore {
  load(): Promise<string | null>;
  save(raw: string): Promise<void>;
  clear(): Promise<void>;
}

/** A completed request from a previous sign-in must not mutate the new session, even for the same owner. */
export function createSendSessionTracker(readOwner: () => string) {
  let generation = 0;
  return {
    capture: () => ({ owner: readOwner(), generation } as const),
    isCurrent: (s: { owner: string; generation: number }) =>
      Boolean(s.owner) && s.owner === readOwner() && s.generation === generation,
    changed: () => { generation += 1; },
  };
}

export interface UndoSendDeps {
  session?: ReturnType<typeof createSendSessionTracker>;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Identity the queue belongs to. Persisted entries are discarded for any other owner. */
  ownerId(): Promise<string>;
  /** POST /v1/mail/send/:jobId/undo */
  undoSend(jobId: string): Promise<void>;
  /** DELETE /v1/mail/scheduled/:jobId */
  cancelScheduled(jobId: string): Promise<void>;
  /** Single read of the job; null when unknown. Must not throw for "not found". */
  getJobState(jobId: string): Promise<UndoJobState | null>;
  /** Polls until the job leaves SCHEDULED; null when it stays unknown. */
  waitForJob(jobId: string): Promise<UndoJobState | null>;
  /** Create (id null) or update a server draft and verify it. Calls onCreated as soon as an id exists. */
  saveDraft(id: string | null, input: DraftInput, onCreated: (id: string) => void): Promise<string>;
  deleteDraft(id: string): Promise<void>;
  isTooLate(err: unknown): boolean;
  describeError(err: unknown, fallback: string): string;
  failureMessage(error: string | undefined): string;
  formatScheduledAt(iso: string): string;
  store: UndoSendStore;
}

interface Entry {
  id: string;
  kind: UndoKind;
  phase: UndoPhase;
  dueAtMs: number;
  windowMs: number;
  sendAt?: string;
  draftId: string | null;
  draft: DraftInput;
  /** False after a cold start: attachment bytes are never persisted. */
  attachmentsInMemory: boolean;
  hadAttachments: boolean;
  message?: string;
  tone: UndoTone;
  restoring: boolean;
  token: number;
  timer: unknown;
}

interface StoredEntry {
  id: string;
  kind: UndoKind;
  phase: UndoPhase;
  dueAtMs: number;
  windowMs: number;
  sendAt?: string;
  draftId: string | null;
  draft: DraftInput;
  hadAttachments: boolean;
  message?: string;
  tone: UndoTone;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function parseStored(raw: string): { ownerId: string; entries: StoredEntry[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const root = parsed as { v?: unknown; ownerId?: unknown; entries?: unknown } | null;
  if (!root || root.v !== STORE_VERSION || typeof root.ownerId !== 'string' || !Array.isArray(root.entries)) return null;
  const entries: StoredEntry[] = [];
  for (const item of root.entries as Array<Record<string, unknown>>) {
    const draft = item?.draft as DraftInput | undefined;
    if (
      !item || typeof item.id !== 'string' || !item.id ||
      (item.kind !== 'send' && item.kind !== 'scheduled') ||
      !['pending', 'dispatching', 'undoing', 'unsent', 'failed', 'confirming'].includes(String(item.phase)) ||
      typeof item.dueAtMs !== 'number' || !Number.isFinite(item.dueAtMs) ||
      typeof item.windowMs !== 'number' || !Number.isFinite(item.windowMs) ||
      !draft || typeof draft.subject !== 'string' || typeof draft.body !== 'string' ||
      !isStringArray(draft.to) || !isStringArray(draft.cc) || !isStringArray(draft.bcc)
    ) {
      continue;
    }
    entries.push({
      id: item.id,
      kind: item.kind,
      phase: item.phase as UndoPhase,
      dueAtMs: item.dueAtMs,
      windowMs: item.windowMs,
      sendAt: typeof item.sendAt === 'string' ? item.sendAt : undefined,
      draftId: typeof item.draftId === 'string' && item.draftId ? item.draftId : null,
      draft,
      hadAttachments: item.hadAttachments === true,
      message: typeof item.message === 'string' ? item.message : undefined,
      tone: item.tone === 'error' || item.tone === 'warn' ? item.tone : 'info',
    });
  }
  return { ownerId: root.ownerId, entries };
}

export interface UndoSendController {
  begin(handoff: UndoSendHandoff): void;
  undo(id: string): Promise<UndoResult>;
  /** Restore an unsent or failed message into a server draft and return its id. */
  reopen(id: string): Promise<UndoResult>;
  /** Dismiss an unsent or failed message; its content is saved to Drafts first. */
  dismiss(id: string): Promise<boolean>;
  /** Re-check a send whose outcome could not be confirmed. */
  confirm(id: string): Promise<UndoResult>;
  /** Re-evaluate timers after the app returns to the foreground. */
  resync(): void;
  hydrate(): Promise<void>;
  /** Drop everything (sign-out). Accepted sends are not cancelled. */
  clear(): Promise<void>;
  getState(): UndoSendState;
  subscribe(listener: (state: UndoSendState) => void): () => void;
}

export function createUndoSendController(deps: UndoSendDeps): UndoSendController {
  const entries = new Map<string, Entry>();
  let session = deps.session?.capture();
  const active = (): boolean => !session || Boolean(deps.session?.isCurrent(session));
  const listeners = new Set<(state: UndoSendState) => void>();
  let notice: UndoNotice | null = null;
  let noticeTimer: unknown = null;
  let noticeSeq = 0;
  let writeChain: Promise<unknown> = Promise.resolve();
  let hydrateSeq = 0;
  let state: UndoSendState = { entries: [], notice: null };

  const view = (e: Entry): UndoSendEntryView => ({
    id: e.id,
    kind: e.kind,
    phase: e.phase,
    dueAtMs: e.dueAtMs,
    windowMs: e.windowMs,
    subject: e.draft.subject,
    to: e.draft.to,
    sendAt: e.sendAt,
    scheduledLabel: e.kind === 'scheduled' && e.sendAt ? deps.formatScheduledAt(e.sendAt) : undefined,
    message: e.message,
    tone: e.tone,
    attachmentsUnverified: e.hadAttachments && !e.attachmentsInMemory,
    busy: e.restoring,
  });

  function emit(): void {
    state = { entries: [...entries.values()].map(view), notice };
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // A faulty listener must not break the queue.
      }
    }
  }

  function persist(): Promise<void> {
    // Capture the owner now, not when a prior write eventually leaves the queue.
    const owner = deps.ownerId();
    const scope = session;
    const run = writeChain
      .then(async () => {
        const ownerId = await owner;
        if (scope !== session || !active() || !ownerId || (scope && scope.owner !== ownerId)) return;
        const live = [...entries.values()];
        if (live.length === 0) {
          await deps.store.clear();
          return;
        }
        const stored: StoredEntry[] = live.map((e) => {
          const { attachments: _bytes, ...draft } = e.draft;
          return {
            id: e.id,
            kind: e.kind,
            phase: e.phase,
            dueAtMs: e.dueAtMs,
            windowMs: e.windowMs,
            sendAt: e.sendAt,
            draftId: e.draftId,
            draft,
            hadAttachments: e.hadAttachments,
            message: e.message,
            tone: e.tone,
          };
        });
        await deps.store.save(JSON.stringify({ v: STORE_VERSION, ownerId, entries: stored }));
      })
      .catch(() => undefined);
    writeChain = run;
    return run;
  }

  function notify(text: string, tone: UndoTone): void {
    if (noticeTimer !== null) deps.clearTimer(noticeTimer);
    const id = (noticeSeq += 1);
    notice = { id, text, tone };
    noticeTimer = deps.setTimer(() => {
      if (notice?.id !== id) return;
      notice = null;
      noticeTimer = null;
      emit();
    }, UNDO_NOTICE_MS);
    emit();
  }

  function stopTimer(e: Entry): void {
    if (e.timer !== null) deps.clearTimer(e.timer);
    e.timer = null;
  }

  const stale = (e: Entry, token: number): boolean => !active() || e.token !== token || entries.get(e.id) !== e;

  function drop(e: Entry, options: { deleteDraft: boolean }): void {
    stopTimer(e);
    e.token += 1;
    entries.delete(e.id);
    const draftId = e.draftId;
    if (options.deleteDraft && draftId) {
      // The send contract carries no draftId, so the autosaved draft is removed once the send is final.
      void deps.deleteDraft(draftId).catch(() => undefined);
    }
    void persist();
    emit();
  }

  function arm(e: Entry): void {
    stopTimer(e);
    const token = (e.token += 1);
    const wait = e.dueAtMs - deps.now();
    if (e.kind === 'scheduled') {
      e.phase = 'pending';
      e.timer = deps.setTimer(() => {
        e.timer = null;
        // The toast expires long before delivery. Do not claim SENT or delete an unconfirmed draft.
        if (!stale(e, token)) drop(e, { deleteDraft: false });
      }, Math.max(0, wait));
      return;
    }
    if (wait > 0) {
      e.phase = 'pending';
      e.timer = deps.setTimer(() => {
        e.timer = null;
        if (!stale(e, token)) dispatching(e, token);
      }, wait);
      return;
    }
    dispatching(e, token);
  }

  function dispatching(e: Entry, token: number): void {
    e.phase = 'dispatching';
    e.timer = deps.setTimer(() => {
      e.timer = null;
      if (!stale(e, token)) void poll(e, token);
    }, Math.max(0, e.dueAtMs + UNDO_DISPATCH_GRACE_MS - deps.now()));
    void persist();
    emit();
  }

  async function poll(e: Entry, token: number): Promise<void> {
    let job: UndoJobState | null = null;
    try {
      job = await deps.waitForJob(e.id);
    } catch {
      job = null;
    }
    if (stale(e, token)) return;
    if (job?.status === 'FAILED') {
      // A failure after the window would otherwise be silent and the content lost.
      e.phase = 'failed';
      e.message = deps.failureMessage(job.error);
      e.tone = 'error';
      void persist();
      emit();
      return;
    }
    if (job?.status === 'CANCELLED') {
      e.phase = 'unsent';
      e.message = 'This send was cancelled. Reopen it to edit.';
      e.tone = 'warn';
      void persist();
      emit();
      return;
    }
    if (job?.status === 'SENT') {
      drop(e, { deleteDraft: true });
      notify('Message sent', 'info');
      return;
    }
    // A timeout or a still-SCHEDULED job says nothing about eventual delivery.
    e.phase = 'confirming';
    e.message = 'Delivery unconfirmed. Check status before sending again.';
    e.tone = 'warn';
    void persist();
    emit();
  }

  function draftInput(e: Entry): DraftInput {
    // [] intentionally removes stale autosaved files. Only omit bytes when known files were lost
    // across restart, so PATCH preserves any server copy; the host warns before opening or saving.
    return e.attachmentsInMemory || !e.hadAttachments ? { ...e.draft, attachments: e.draft.attachments ?? [] } : e.draft;
  }

  async function restore(e: Entry): Promise<UndoResult> {
    if (!active() || e.restoring) return { status: 'ignored' };
    stopTimer(e);
    const token = (e.token += 1);
    e.phase = e.phase === 'failed' ? 'failed' : 'unsent';
    e.restoring = true;
    e.message = undefined;
    e.tone = 'info';
    // If we crash during the save, cancellation itself is already confirmed.
    void persist();
    emit();
    try {
      const id = await deps.saveDraft(e.draftId, draftInput(e), (created) => {
        if (stale(e, token)) return;
        e.draftId = created;
        void persist();
      });
      if (stale(e, token)) return { status: 'ignored' };
      e.draftId = id;
      e.restoring = false;
      // The draft now belongs to the reopened composer: never delete it here.
      drop(e, { deleteDraft: false });
      return { status: 'restored', draftId: id, checkAttachments: e.hadAttachments && !e.attachmentsInMemory };
    } catch (err) {
      if (stale(e, token)) return { status: 'ignored' };
      e.restoring = false;
      e.message = deps.describeError(err, 'Could not reopen the draft.');
      e.tone = 'error';
      void persist();
      emit();
      return { status: 'error', message: e.message };
    }
  }

  async function undo(id: string): Promise<UndoResult> {
    const e = entries.get(id);
    if (!active() || !e || e.phase !== 'pending') return { status: 'ignored' };
    if (deps.now() >= e.dueAtMs) {
      arm(e);
      return { status: 'ignored' };
    }
    stopTimer(e);
    const token = (e.token += 1);
    e.phase = 'undoing';
    e.message = undefined;
    e.tone = 'info';
    void persist();
    emit();
    try {
      if (e.kind === 'send') await deps.undoSend(e.id);
      else await deps.cancelScheduled(e.id);
    } catch (err) {
      if (stale(e, token)) return { status: 'ignored' };
      if (deps.isTooLate(err)) {
        // Another device may have cancelled it first: that is a success, not "too late".
        let job: UndoJobState | null = null;
        try {
          job = await deps.getJobState(e.id);
        } catch {
          job = null;
        }
        if (stale(e, token)) return { status: 'ignored' };
        if (job?.status === 'CANCELLED') return restore(e);
        if (job?.status === 'FAILED') {
          e.phase = 'failed';
          e.message = deps.failureMessage(job.error);
          e.tone = 'error';
          void persist();
          emit();
          return { status: 'error', message: e.message };
        }
        if (job?.status === 'SENT') {
          drop(e, { deleteDraft: true });
          notify(
            e.kind === 'send' ? 'Too late to undo. The email was already sent.' : 'This scheduled send no longer exists.',
            'warn',
          );
          return { status: 'too_late' };
        }
        // Unknown outcome: keep the draft and never claim the send completed.
        e.phase = 'confirming';
        e.message = 'Could not confirm whether the send went out. Check again before editing.';
        e.tone = 'warn';
        void persist();
        emit();
        return { status: 'error', message: e.message };
      }
      const message = `Could not undo: ${deps.describeError(err, 'Please try again.')}`;
      e.message = message;
      e.tone = 'error';
      arm(e);
      void persist();
      emit();
      return { status: 'error', message };
    }
    if (stale(e, token)) return { status: 'ignored' };
    // A 200 from undo is not proof: the server can report success while dispatch is in flight
    // (systems-1 #124). Restore only after the job reads back CANCELLED.
    let job: UndoJobState | null = null;
    try {
      job = await deps.getJobState(e.id);
    } catch {
      job = null;
    }
    if (stale(e, token)) return { status: 'ignored' };
    if (job?.status === 'CANCELLED') return restore(e);
    if (job?.status === 'SENT') {
      drop(e, { deleteDraft: true });
      notify('Too late to undo. The email was already sent.', 'warn');
      return { status: 'too_late' };
    }
    if (job?.status === 'FAILED') {
      e.phase = 'failed';
      e.message = deps.failureMessage(job.error);
      e.tone = 'error';
      void persist();
      emit();
      return { status: 'error', message: e.message };
    }
    e.phase = 'confirming';
    e.message = 'Undo not confirmed. The email may have gone out. Check before editing.';
    e.tone = 'warn';
    void persist();
    emit();
    return { status: 'error', message: e.message };
  }

  async function confirm(id: string): Promise<UndoResult> {
    const e = entries.get(id);
    if (!active() || !e || e.phase !== 'confirming') return { status: 'ignored' };
    e.phase = 'dispatching';
    e.message = 'Checking delivery…';
    emit();
    stopTimer(e);
    const token = (e.token += 1);
    await poll(e, token);
    return { status: 'ignored' };
  }

  async function dismiss(id: string): Promise<boolean> {
    const e = entries.get(id);
    if (!active() || !e || (e.phase !== 'unsent' && e.phase !== 'failed') || e.restoring) return false;
    const token = (e.token += 1);
    e.restoring = true;
    emit();
    try {
      const saved = await deps.saveDraft(e.draftId, draftInput(e), (created) => {
        if (stale(e, token)) return;
        e.draftId = created;
        void persist();
      });
      if (stale(e, token)) return false;
      e.draftId = saved;
      e.restoring = false;
      const unverified = e.hadAttachments && !e.attachmentsInMemory;
      drop(e, { deleteDraft: false });
      notify(unverified ? 'Saved to Drafts. Attachments could not be verified.' : 'Saved to Drafts', unverified ? 'warn' : 'info');
      return true;
    } catch (err) {
      if (stale(e, token)) return false;
      e.restoring = false;
      e.message = `Could not save to Drafts: ${deps.describeError(err, 'Please try again.')}`;
      e.tone = 'error';
      void persist();
      emit();
      return false;
    }
  }

  function begin(handoff: UndoSendHandoff): void {
    // Never let the queue break the composer's send flow.
    try {
      if (!handoff || typeof handoff.jobId !== 'string' || !handoff.jobId) return;
      if (!entries.size) session = deps.session?.capture();
      if (!active()) return;
      const existing = entries.get(handoff.jobId);
      if (existing) {
        stopTimer(existing);
        existing.token += 1;
      }
      const now = deps.now();
      let dueAtMs: number;
      let windowMs: number;
      if (handoff.kind === 'scheduled') {
        dueAtMs = now + UNDO_SCHEDULED_TOAST_MS;
        windowMs = UNDO_SCHEDULED_TOAST_MS;
      } else {
        const seconds = Number.isFinite(handoff.undoSeconds) && (handoff.undoSeconds ?? 0) > 0
          ? (handoff.undoSeconds as number)
          : DEFAULT_WINDOW_SECONDS;
        const parsed = handoff.sendAt ? Date.parse(handoff.sendAt) : NaN;
        const fallback = now + seconds * 1000;
        // A device clock far from the server's would make the countdown meaningless; the server still
        // decides whether Undo succeeds, so an out-of-range value only changes what is displayed.
        dueAtMs = Number.isFinite(parsed) ? Math.min(parsed, now + MAX_WINDOW_MS) : fallback;
        windowMs = Math.max(1000, Math.min(MAX_WINDOW_MS, seconds * 1000));
      }
      const entry: Entry = {
        id: handoff.jobId,
        kind: handoff.kind,
        phase: 'pending',
        dueAtMs,
        windowMs,
        sendAt: handoff.sendAt ?? undefined,
        draftId: handoff.draftId ?? null,
        draft: handoff.draft,
        attachmentsInMemory: true,
        hadAttachments: (handoff.draft.attachments?.length ?? 0) > 0,
        tone: 'info',
        restoring: false,
        token: 0,
        timer: null,
      };
      entries.set(entry.id, entry);
      arm(entry);
      void persist();
      emit();
    } catch {
      // ignored on purpose
    }
  }

  async function hydrate(): Promise<void> {
    const seq = ++hydrateSeq;
    if (!entries.size) session = deps.session?.capture();
    const [raw, owner] = await Promise.all([deps.store.load(), deps.ownerId()]);
    if (seq !== hydrateSeq) return;
    const parsed = raw ? parseStored(raw) : null;
    if (!active() || !owner || (raw && (!parsed || parsed.ownerId !== owner))) {
      await clear();
      return;
    }
    if (!parsed) return;
    const revived: Entry[] = [];
    for (const item of parsed.entries) {
      if (entries.has(item.id)) continue;
      const entry: Entry = {
        id: item.id,
        kind: item.kind,
        // Don't repeat a cancellation after a crash; reconcile its server result instead.
        phase: item.phase === 'undoing' ? 'confirming' : item.phase,
        dueAtMs: item.dueAtMs,
        windowMs: item.windowMs,
        sendAt: item.sendAt,
        draftId: item.draftId,
        draft: item.draft,
        attachmentsInMemory: false,
        hadAttachments: item.hadAttachments,
        message: item.message,
        tone: item.tone,
        restoring: false,
        token: 0,
        timer: null,
      };
      entries.set(entry.id, entry);
      revived.push(entry);
    }
    for (const entry of revived) {
      if (entry.phase === 'confirming') void confirm(entry.id);
      else if (entry.phase === 'pending' || entry.phase === 'dispatching') arm(entry);
    }
    emit();
  }

  async function clear(): Promise<void> {
    hydrateSeq += 1;
    session = deps.session?.capture();
    for (const e of entries.values()) {
      stopTimer(e);
      e.token += 1;
    }
    entries.clear();
    if (noticeTimer !== null) deps.clearTimer(noticeTimer);
    noticeTimer = null;
    notice = null;
    emit();
    // Serialize the clear with old writes and any new session's first save.
    writeChain = writeChain.then(() => deps.store.clear()).catch(() => undefined);
    await writeChain;
  }

  function resync(): void {
    if (!active()) { void clear(); return; }
    for (const e of entries.values()) {
      if (e.phase === 'confirming') {
        void confirm(e.id);
      } else if (e.phase === 'pending' || e.phase === 'dispatching') {
        arm(e);
      }
    }
    emit();
  }

  return {
    begin,
    undo,
    reopen: async (id) => {
      const e = entries.get(id);
      if (!e || (e.phase !== 'unsent' && e.phase !== 'failed')) return { status: 'ignored' };
      return restore(e);
    },
    dismiss,
    confirm,
    resync,
    hydrate,
    clear,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// ---------------------------------------------------------------- presentation

export type UndoActionKind = 'undo' | 'retry' | 'open' | 'edit' | 'check';

export interface UndoSendPresentation {
  key: string;
  entryId: string | null;
  /** Visible line; may contain a ticking countdown. */
  text: string;
  /** Stable text for screen readers; does not change every second. */
  spoken: string;
  tone: UndoTone;
  /** Remaining fraction 0..1, or null when there is no countdown. */
  progress: number | null;
  busy: boolean;
  action: { kind: UndoActionKind; label: string; accessibilityLabel: string } | null;
  dismissable: boolean;
  /** Attachments could not be verified after a restart; warn before reopening or saving. */
  confirmUnverified: boolean;
}

/** The controller synchronously reserves each entry via phase/restoring before its first await.
 * Never lock the whole host: a slow Check or draft save must not consume another job's Undo window. */
export async function runUndoSendAction(controller: UndoSendController, shown: UndoSendPresentation): Promise<UndoResult> {
  const { entryId, action, busy } = shown;
  if (!entryId || !action || busy) return { status: 'ignored' };
  if (action.kind === 'check') return controller.confirm(entryId);
  if (action.kind === 'undo' || action.kind === 'retry') return controller.undo(entryId);
  return controller.reopen(entryId);
}

export function presentUndoSend(state: UndoSendState, nowMs: number): UndoSendPresentation | null {
  const live = (e: UndoSendEntryView): boolean => e.phase === 'pending' || e.phase === 'dispatching' || e.phase === 'undoing';
  // A running Undo window always wins: a notice or an older failure must never hide it.
  const latest = [...state.entries].reverse();
  const liveEntry = latest.find((item) => item.phase === 'pending' && item.dueAtMs > nowMs) ?? latest.find(live);
  if (!liveEntry && state.notice) {
    return {
      key: `notice:${state.notice.id}`,
      entryId: null,
      text: state.notice.text,
      spoken: state.notice.text,
      tone: state.notice.tone,
      progress: null,
      busy: false,
      action: null,
      dismissable: false,
      confirmUnverified: false,
    };
  }
  const attention = [...state.entries].reverse().find((e) => e.phase === 'failed' || e.phase === 'unsent' || e.phase === 'confirming');
  const e = liveEntry ?? attention;
  if (!e) return null;
  const secondsLeft = Math.max(0, Math.ceil((e.dueAtMs - nowMs) / 1000));
  const progress = e.windowMs > 0 ? Math.max(0, Math.min(1, (e.dueAtMs - nowMs) / e.windowMs)) : 0;
  const base = { key: `entry:${e.id}`, entryId: e.id, busy: e.busy, tone: e.tone, confirmUnverified: e.attachmentsUnverified };

  if (e.phase === 'confirming') {
    const text = e.message ?? 'Could not confirm the send.';
    return {
      ...base, text, spoken: text, tone: 'warn', progress: null, dismissable: false,
      action: { kind: 'check', label: 'Check', accessibilityLabel: 'Check whether the message was sent' },
    };
  }
  if (e.phase === 'failed') {
    const text = e.message ?? 'This email could not be sent.';
    return {
      ...base, text, spoken: text, tone: 'error', progress: null, dismissable: !e.busy,
      action: e.busy ? null : { kind: 'edit', label: 'Edit', accessibilityLabel: 'Edit message that failed to send' },
    };
  }
  if (e.phase === 'unsent') {
    const text = e.busy ? 'Reopening draft…' : e.message ?? 'Message unsent. Your draft is ready.';
    return {
      ...base, text, spoken: text, progress: null, dismissable: !e.busy,
      action: e.busy ? null : { kind: 'open', label: 'Open draft', accessibilityLabel: 'Open unsent draft' },
    };
  }
  if (e.phase === 'undoing') {
    return { ...base, text: 'Undoing…', spoken: 'Undoing', progress: null, dismissable: false, action: null };
  }
  const retry = e.tone === 'error' && Boolean(e.message);
  const undoLabel = e.kind === 'scheduled' ? 'Undo scheduled send' : 'Undo send';
  const action = {
    kind: (retry ? 'retry' : 'undo') as UndoActionKind,
    label: retry ? 'Retry' : 'Undo',
    accessibilityLabel: retry ? `Retry: ${undoLabel.toLowerCase()}` : undoLabel,
  };
  if (e.phase === 'dispatching' || secondsLeft === 0) {
    const text = e.phase === 'dispatching' && e.tone !== 'error' ? e.message ?? 'Sending…' : 'Checking delivery…';
    return { ...base, text, spoken: text, progress: null, dismissable: false, action: null };
  }
  if (e.kind === 'scheduled') {
    const when = e.scheduledLabel ? `Scheduled for ${e.scheduledLabel}` : 'Email scheduled';
    const text = e.message ?? when;
    return { ...base, text, spoken: e.message ?? 'Email scheduled. Undo is available.', progress, dismissable: false, action };
  }
  const text = e.message ?? `Sending in ${secondsLeft}s`;
  return { ...base, text, spoken: e.message ?? 'Sending message. Undo is available.', progress, dismissable: false, action };
}
