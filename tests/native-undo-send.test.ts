import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  createSendSessionTracker,
  createUndoSendController,
  presentUndoSend,
  runUndoSendAction,
  UNDO_DISPATCH_GRACE_MS,
  type UndoSendDeps,
  type UndoSendHandoff,
} from '../apps/mobile/src/lib/undo-send-core.js';

const draft = {
  accountId: 'acc', to: ['a@x.com'], cc: [], bcc: [], subject: 'Hello', body: '**hi**',
  attachments: [{ filename: 'f.txt', contentType: 'text/plain', contentBase64: 'QUJD' }],
};
const handoff = (over: Partial<UndoSendHandoff> = {}): UndoSendHandoff => ({
  jobId: 'job1', kind: 'send', undoSeconds: 5, draftId: 'd1', draft, ...over,
});

function setup(over: Partial<UndoSendDeps> = {}) {
  let saved: string | null = null;
  const deps: UndoSendDeps = {
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    ownerId: async () => 'u1',
    undoSend: vi.fn(async () => undefined),
    cancelScheduled: vi.fn(async () => undefined),
    getJobState: vi.fn(async () => ({ status: 'CANCELLED' as const })),
    waitForJob: vi.fn(async () => ({ status: 'SENT' as const })),
    saveDraft: vi.fn(async (id) => id ?? 'newdraft'),
    deleteDraft: vi.fn(async () => undefined),
    isTooLate: (e) => (e as { status?: number })?.status === 409,
    describeError: (e, f) => (e instanceof Error ? e.message : f),
    failureMessage: (e) => e ?? 'failed',
    formatScheduledAt: (iso) => `at ${iso}`,
    store: {
      load: async () => saved,
      save: async (raw) => { saved = raw; },
      clear: async () => { saved = null; },
    },
    ...over,
  };
  return { deps, ctl: createUndoSendController(deps), stored: () => saved };
}
const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

describe('undo send queue', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps counting with no composer mounted and finalizes after the window', async () => {
    const { ctl, deps } = setup();
    ctl.begin(handoff());
    expect(ctl.getState().entries[0]?.phase).toBe('pending');
    await vi.advanceTimersByTimeAsync(5000);
    expect(ctl.getState().entries[0]?.phase).toBe('dispatching');
    await vi.advanceTimersByTimeAsync(UNDO_DISPATCH_GRACE_MS);
    await flush();
    expect(deps.waitForJob).toHaveBeenCalledWith('job1');
    expect(ctl.getState().entries).toHaveLength(0);
    expect(ctl.getState().notice?.text).toBe('Message sent');
    expect(deps.deleteDraft).toHaveBeenCalledWith('d1');
  });

  it('undo inside the window cancels the job and restores the draft with attachments', async () => {
    const { ctl, deps } = setup();
    ctl.begin(handoff());
    const result = await ctl.undo('job1');
    expect(deps.undoSend).toHaveBeenCalledWith('job1');
    expect(result).toEqual({ status: 'restored', draftId: 'd1', checkAttachments: false });
    expect(vi.mocked(deps.saveDraft).mock.calls[0]?.[1].attachments).toHaveLength(1);
    expect(deps.deleteDraft).not.toHaveBeenCalled();
    expect(ctl.getState().entries).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10000);
    expect(deps.waitForJob).not.toHaveBeenCalled();
  });

  it('409 with job SENT reports too late, never restores, and removes the draft', async () => {
    const { ctl, deps } = setup({
      undoSend: vi.fn(async () => { throw { status: 409 }; }),
      getJobState: vi.fn(async () => ({ status: 'SENT' as const })),
    });
    ctl.begin(handoff());
    expect(await ctl.undo('job1')).toEqual({ status: 'too_late' });
    expect(ctl.getState().notice?.text).toMatch(/Too late/);
    expect(deps.saveDraft).not.toHaveBeenCalled();
    expect(deps.deleteDraft).toHaveBeenCalledWith('d1');
  });

  it('409 with unknown job state keeps the draft and asks to check', async () => {
    const { ctl, deps } = setup({ undoSend: vi.fn(async () => { throw { status: 409 }; }), getJobState: vi.fn(async () => null) });
    ctl.begin(handoff());
    expect((await ctl.undo('job1')).status).toBe('error');
    expect(ctl.getState().entries[0]?.phase).toBe('confirming');
    expect(deps.deleteDraft).not.toHaveBeenCalled();
    expect(presentUndoSend(ctl.getState(), Date.now())?.action?.kind).toBe('check');
  });

  it('unknown poll result never claims sent nor deletes the draft; Check confirms later', async () => {
    const waitForJob = vi.fn(async () => null as null | { status: 'SENT' });
    const { ctl, deps } = setup({ waitForJob });
    ctl.begin(handoff());
    await vi.advanceTimersByTimeAsync(5000 + UNDO_DISPATCH_GRACE_MS);
    await flush();
    expect(ctl.getState().entries[0]?.phase).toBe('confirming');
    expect(ctl.getState().notice).toBeNull();
    expect(deps.deleteDraft).not.toHaveBeenCalled();
    waitForJob.mockResolvedValueOnce({ status: 'SENT' });
    await ctl.confirm('job1');
    expect(ctl.getState().entries).toHaveLength(0);
    expect(ctl.getState().notice?.text).toBe('Message sent');
    expect(deps.deleteDraft).toHaveBeenCalledWith('d1');
  });

  it('undo 200 while the job reads SENT is too late, never a restorable draft', async () => {
    const { ctl, deps } = setup({ getJobState: vi.fn(async () => ({ status: 'SENT' as const })) });
    ctl.begin(handoff());
    expect(await ctl.undo('job1')).toEqual({ status: 'too_late' });
    expect(deps.saveDraft).not.toHaveBeenCalled();
  });

  it('undo 200 with unknown job state keeps the draft and warns it may have gone out', async () => {
    const { ctl, deps } = setup({ getJobState: vi.fn(async () => null) });
    ctl.begin(handoff());
    expect((await ctl.undo('job1')).status).toBe('error');
    expect(ctl.getState().entries[0]?.phase).toBe('confirming');
    expect(ctl.getState().entries[0]?.message).toMatch(/may have gone out/);
    expect(deps.saveDraft).not.toHaveBeenCalled();
    expect(deps.deleteDraft).not.toHaveBeenCalled();
  });

  it('double tap on Undo calls the server once', async () => {
    const { ctl, deps } = setup();
    ctl.begin(handoff());
    const [a, b] = await Promise.all([ctl.undo('job1'), ctl.undo('job1')]);
    expect(deps.undoSend).toHaveBeenCalledTimes(1);
    expect([a.status, b.status].sort()).toEqual(['ignored', 'restored']);
  });

  it.each([false, true])('a pending Check A never blocks the one-second Undo B (re-login: %s)', async (relogin) => {
    const session = createSendSessionTracker(() => 'u1');
    const { ctl, deps } = setup({ session });
    let finishCheck!: (result: { status: 'SENT' }) => void;
    vi.mocked(deps.waitForJob)
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise((resolve) => { finishCheck = resolve; }));
    ctl.begin(handoff({ jobId: 'A', draftId: 'draftA' }));
    await vi.advanceTimersByTimeAsync(5000 + UNDO_DISPATCH_GRACE_MS);
    const check = presentUndoSend(ctl.getState(), Date.now())!;
    expect(check.action?.kind).toBe('check');
    const checking = runUndoSendAction(ctl, check);
    expect(await runUndoSendAction(ctl, check)).toEqual({ status: 'ignored' });
    expect(deps.waitForJob).toHaveBeenCalledTimes(2); // initial poll + one Check
    if (relogin) {
      session.changed();
      await ctl.clear();
    }
    ctl.begin(handoff({ jobId: 'B', draftId: 'draftB', undoSeconds: 1 }));
    const undo = presentUndoSend(ctl.getState(), Date.now())!;
    expect(undo).toMatchObject({ entryId: 'B', action: { kind: 'undo' } });
    const undoing = runUndoSendAction(ctl, undo);
    expect(deps.undoSend).toHaveBeenCalledWith('B'); // before A resolves, inside B's window
    expect(await runUndoSendAction(ctl, undo)).toEqual({ status: 'ignored' });
    expect(await undoing).toMatchObject({ status: 'restored', draftId: 'draftB' });
    expect(deps.undoSend).toHaveBeenCalledTimes(1);
    finishCheck({ status: 'SENT' });
    await checking;
    expect(ctl.getState().entries).toHaveLength(0);
    expect(deps.deleteDraft).not.toHaveBeenCalledWith('draftB');
    if (relogin) {
      expect(deps.deleteDraft).not.toHaveBeenCalled();
      expect(ctl.getState().notice).toBeNull();
    } else {
      expect(deps.deleteDraft).toHaveBeenCalledWith('draftA');
    }
  });

  it('a pending Save blocks Edit for that draft only, not a new Undo', async () => {
    const { ctl, deps } = setup({ waitForJob: async () => ({ status: 'FAILED' }) });
    let finishSave!: (draftId: string) => void;
    vi.mocked(deps.saveDraft).mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    ctl.begin(handoff());
    await vi.advanceTimersByTimeAsync(5000 + UNDO_DISPATCH_GRACE_MS);
    const edit = presentUndoSend(ctl.getState(), Date.now())!;
    expect(edit.action?.kind).toBe('edit');
    const saving = ctl.dismiss('job1');
    expect(await ctl.dismiss('job1')).toBe(false);
    expect(await runUndoSendAction(ctl, edit)).toEqual({ status: 'ignored' });
    expect(deps.saveDraft).toHaveBeenCalledTimes(1);
    ctl.begin(handoff({ jobId: 'job2', draftId: 'd2', undoSeconds: 1 }));
    const undo = presentUndoSend(ctl.getState(), Date.now())!;
    expect(await runUndoSendAction(ctl, undo)).toMatchObject({ status: 'restored', draftId: 'd2' });
    finishSave('d1');
    expect(await saving).toBe(true);
    expect(deps.saveDraft).toHaveBeenCalledTimes(2);
  });

  it('sign-out during an in-flight Undo does not restore a draft', async () => {
    let release: () => void = () => undefined;
    const { ctl, deps } = setup({ undoSend: vi.fn(() => new Promise<void>((r) => { release = r; })) });
    ctl.begin(handoff());
    const pending = ctl.undo('job1');
    await ctl.clear();
    release();
    expect((await pending).status).toBe('ignored');
    expect(deps.saveDraft).not.toHaveBeenCalled();
  });

  it('a new live window is never hidden by a notice or an older failure', async () => {
    const { ctl } = setup({ waitForJob: vi.fn(async () => ({ status: 'FAILED' as const, error: 'x' })) });
    ctl.begin(handoff({ jobId: 'old' }));
    await vi.advanceTimersByTimeAsync(5000 + UNDO_DISPATCH_GRACE_MS);
    await flush();
    ctl.begin(handoff({ jobId: 'new' }));
    const shown = presentUndoSend(ctl.getState(), Date.now());
    expect(shown?.entryId).toBe('new');
    expect(shown?.action?.kind).toBe('undo');
  });

  it('an empty owner clears live entries and storage on hydrate', async () => {
    const cleared = vi.fn(async () => undefined);
    const { ctl } = setup({ ownerId: async () => '', store: { load: async () => null, save: async () => undefined, clear: cleared } });
    ctl.begin(handoff());
    await ctl.hydrate();
    expect(ctl.getState().entries).toHaveLength(0);
    expect(cleared).toHaveBeenCalled();
  });

  it('409 but job already CANCELLED elsewhere restores the draft', async () => {
    const { ctl } = setup({
      undoSend: vi.fn(async () => { throw { status: 409 }; }),
      getJobState: vi.fn(async () => ({ status: 'CANCELLED' as const })),
    });
    ctl.begin(handoff());
    expect((await ctl.undo('job1')).status).toBe('restored');
  });

  it('network failure on undo keeps the window alive and offers Retry', async () => {
    const { ctl } = setup({ undoSend: vi.fn(async () => { throw new Error('offline'); }) });
    ctl.begin(handoff());
    const result = await ctl.undo('job1');
    expect(result.status).toBe('error');
    const entry = ctl.getState().entries[0];
    expect(entry?.phase).toBe('pending');
    expect(presentUndoSend(ctl.getState(), Date.now())?.action?.kind).toBe('retry');
  });

  it('a FAILED job after the window keeps the content and offers Edit', async () => {
    const { ctl, deps } = setup({ waitForJob: vi.fn(async () => ({ status: 'FAILED' as const, error: 'too large' })) });
    ctl.begin(handoff());
    await vi.advanceTimersByTimeAsync(5000 + UNDO_DISPATCH_GRACE_MS);
    await flush();
    const entry = ctl.getState().entries[0];
    expect(entry?.phase).toBe('failed');
    expect(deps.deleteDraft).not.toHaveBeenCalled();
    const shown = presentUndoSend(ctl.getState(), Date.now());
    expect(shown?.action?.kind).toBe('edit');
    expect((await ctl.reopen('job1')).status).toBe('restored');
  });

  it('scheduled send offers cancel via DELETE and no countdown poll', async () => {
    const { ctl, deps } = setup();
    ctl.begin(handoff({ kind: 'scheduled', jobId: 's1', sendAt: '2026-02-01T09:00:00Z', undoSeconds: undefined }));
    expect(presentUndoSend(ctl.getState(), Date.now())?.text).toBe('Scheduled for at 2026-02-01T09:00:00Z');
    await ctl.undo('s1');
    expect(deps.cancelScheduled).toHaveBeenCalledWith('s1');
    expect(deps.undoSend).not.toHaveBeenCalled();
  });

  it('uses server sendAt for the countdown and clamps a skewed clock', () => {
    const { ctl } = setup();
    ctl.begin(handoff({ sendAt: new Date(Date.now() + 3000).toISOString() }));
    expect(presentUndoSend(ctl.getState(), Date.now())?.text).toBe('Sending in 3s');
    ctl.begin(handoff({ jobId: 'job2', sendAt: new Date(Date.now() + 3_600_000).toISOString() }));
    const e = ctl.getState().entries.find((x) => x.id === 'job2');
    expect(e!.dueAtMs - Date.now()).toBeLessThanOrEqual(61_000);
  });

  it('persists text only, resumes after a cold start, and ignores another owner', async () => {
    const a = setup();
    a.ctl.begin(handoff());
    await flush();
    const raw = a.stored()!;
    expect(raw).not.toContain('contentBase64');
    const b = setup({ store: { load: async () => raw, save: async () => undefined, clear: async () => undefined } });
    await b.ctl.hydrate();
    expect(b.ctl.getState().entries[0]?.id).toBe('job1');
    expect(presentUndoSend(b.ctl.getState(), Date.now())?.confirmUnverified).toBe(true);
    const cleared = vi.fn(async () => undefined);
    const c = setup({ ownerId: async () => 'other', store: { load: async () => raw, save: async () => undefined, clear: cleared } });
    await c.ctl.hydrate();
    expect(c.ctl.getState().entries).toHaveLength(0);
    expect(cleared).toHaveBeenCalled();
  });

  it('a cold-started entry that had attachments flags the reopened draft', async () => {
    const a = setup();
    a.ctl.begin(handoff());
    await flush();
    const raw = a.stored()!;
    const b = setup({ store: { load: async () => raw, save: async () => undefined, clear: async () => undefined } });
    await b.ctl.hydrate();
    const result = await b.ctl.undo('job1');
    expect(result).toEqual({ status: 'restored', draftId: 'd1', checkAttachments: true });
    expect(vi.mocked(b.deps.saveDraft).mock.calls[0]?.[1].attachments).toBeUndefined();
  });

  it('preserves failure after a closed undo window rather than deleting the draft', async () => {
    const { ctl, deps } = setup({
      undoSend: async () => { throw { status: 409 }; },
      getJobState: async () => ({ status: 'FAILED', error: 'too large' }),
    });
    ctl.begin(handoff());
    await ctl.undo('job1');
    expect(presentUndoSend(ctl.getState(), Date.now())?.action?.kind).toBe('edit');
    expect(deps.deleteDraft).not.toHaveBeenCalled();
  });

  it('never announces success for a SCHEDULED poll or offers Undo after sendAt', async () => {
    const { ctl, deps } = setup({ waitForJob: async () => ({ status: 'SCHEDULED' }) });
    ctl.begin(handoff());
    await vi.advanceTimersByTimeAsync(5000);
    expect(presentUndoSend(ctl.getState(), Date.now())?.action).toBeNull();
    expect((await ctl.undo('job1')).status).toBe('ignored');
    await vi.advanceTimersByTimeAsync(UNDO_DISPATCH_GRACE_MS);
    expect(presentUndoSend(ctl.getState(), Date.now())?.action?.kind).toBe('check');
    expect(deps.deleteDraft).not.toHaveBeenCalled();
    expect(deps.undoSend).not.toHaveBeenCalled();
  });

  it('prioritizes a new one-second window over an old sent notice', async () => {
    const { ctl } = setup();
    ctl.begin(handoff());
    await vi.advanceTimersByTimeAsync(6200);
    ctl.begin(handoff({ jobId: 'next', undoSeconds: 1 }));
    expect(presentUndoSend(ctl.getState(), Date.now())).toMatchObject({ entryId: 'next', text: 'Sending in 1s' });
  });

  it('an expired scheduled toast is not proof of a successful delivery', async () => {
    const { ctl, deps } = setup();
    ctl.begin(handoff({ kind: 'scheduled' }));
    await vi.advanceTimersByTimeAsync(6100);
    expect(ctl.getState().entries).toHaveLength(0);
    expect(deps.deleteDraft).not.toHaveBeenCalled();
    expect(ctl.getState().notice).toBeNull();
  });

  it('rejects owner change and same-user sign-out/sign-in during sendMail', () => {
    let owner = 'u1';
    const session = createSendSessionTracker(() => owner);
    const captured = session.capture();
    expect(session.isCurrent(captured)).toBe(true);
    owner = 'u2';
    expect(session.isCurrent(captured)).toBe(false);
    owner = 'u1';
    session.changed();
    expect(session.isCurrent(captured)).toBe(false);
    owner = '';
    expect(session.isCurrent(session.capture())).toBe(false);
  });

  it('rejects a cancellation response from a previous owner even before auth listeners run', async () => {
    let owner = 'u1';
    const session = createSendSessionTracker(() => owner);
    const { ctl, deps } = setup({ session, ownerId: async () => owner });
    ctl.begin(handoff());
    const pending = ctl.undo('job1');
    owner = 'u2';
    expect((await pending).status).toBe('ignored');
    expect(deps.saveDraft).not.toHaveBeenCalled();
    await ctl.hydrate();
    expect(ctl.getState().entries).toHaveLength(0);
  });

  it('ignores a late hydrate after sign-out, including any pending timers', async () => {
    const first = setup();
    first.ctl.begin(handoff());
    await flush();
    const raw = first.stored();
    expect(raw).toBeTruthy();
    let resume!: (value: string | null) => void;
    const { ctl, deps } = setup({ store: {
      load: () => new Promise((done) => { resume = done; }), save: async () => undefined, clear: async () => undefined,
    } });
    const pending = ctl.hydrate();
    await ctl.clear();
    resume(raw);
    await pending;
    await vi.advanceTimersByTimeAsync(9000);
    expect(ctl.getState().entries).toHaveLength(0);
    expect(deps.waitForJob).not.toHaveBeenCalled();
  });

  it('explicitly removes stale autosaved attachments when none were sent after cold start', async () => {
    const first = setup();
    first.ctl.begin(handoff({ draft: { ...draft, attachments: [] } }));
    await flush();
    const b = setup({ store: { load: async () => first.stored(), save: async () => undefined, clear: async () => undefined } });
    await b.ctl.hydrate();
    expect(await b.ctl.undo('job1')).toMatchObject({ status: 'restored', checkAttachments: false });
    expect(vi.mocked(b.deps.saveDraft).mock.calls[0]?.[1].attachments).toEqual([]);
  });

  it('reconciles a cold, expired send without an Undo or retry button', async () => {
    const first = setup();
    first.ctl.begin(handoff());
    await flush();
    const raw = first.stored();
    vi.setSystemTime(Date.now() + 10_000);
    const b = setup({ store: { load: async () => raw, save: async () => undefined, clear: async () => undefined } });
    await b.ctl.hydrate();
    expect(presentUndoSend(b.ctl.getState(), Date.now())?.action).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(b.ctl.getState().notice?.text).toBe('Message sent');
    expect(b.deps.undoSend).not.toHaveBeenCalled();
  });

  it('ignores a late completion after clear (sign-out)', async () => {
    const { ctl } = setup();
    ctl.begin(handoff());
    await ctl.clear();
    await vi.advanceTimersByTimeAsync(20000);
    expect(ctl.getState().entries).toHaveLength(0);
    expect(ctl.getState().notice).toBeNull();
  });
});
