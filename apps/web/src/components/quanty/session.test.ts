import { describe, expect, it } from 'vitest';
import {
  CLEANUP_APPROVAL_UI_MS,
  contextChanged,
  createQuantySessionStore,
  focusToRestore,
  liveApprovalId,
  nextQuantyTurnId,
  panelMode,
  quantySessionKey,
  requestMessages,
  releaseQuantySession,
  retryBase,
  staleReviewCards,
  type QuantyChatTurn,
} from './session';

function turn(id: string, extra: Partial<QuantyChatTurn> = {}): QuantyChatTurn {
  return { id, role: 'user', content: id, ...extra };
}

describe('Quanty session scope', () => {
  it('keeps turns for the same account across repeated activation (thread or module change)', () => {
    const store = createQuantySessionStore<QuantyChatTurn>();
    const accountA = quantySessionKey('account-a', 'login-a');
    store.activate(accountA);
    store.update(accountA, (cur) => ({ ...cur, turns: [turn('a1')], savedDrafts: { a1: 'draft-1' } }));
    store.activate(accountA);
    expect(store.snapshot(accountA).turns.map(({ id }) => id)).toEqual(['a1']);
    expect(store.snapshot(accountA).savedDrafts).toEqual({ a1: 'draft-1' });
  });

  it('wipes on account change and never resurrects the previous account', () => {
    const store = createQuantySessionStore<QuantyChatTurn>();
    const accountA = quantySessionKey('account-a', 'login-a');
    const accountB = quantySessionKey('account-b', 'login-a');
    store.activate(accountA);
    store.update(accountA, (cur) => ({ ...cur, turns: [turn('a1')] }));
    store.activate(accountB);
    expect(store.snapshot(accountB).turns).toEqual([]);
    expect(store.snapshot(accountA).turns).toEqual([]);
    store.update(accountB, (cur) => ({ ...cur, turns: [turn('b1')] }));
    store.activate(accountA);
    expect(store.snapshot(accountA).turns).toEqual([]);
    expect(store.snapshot(accountB).turns).toEqual([]);
    expect(store.currentKey()).toBe(accountA);
  });

  it('drops late writes addressed to an inactive session', () => {
    const store = createQuantySessionStore<QuantyChatTurn>();
    const accountA = quantySessionKey('account-a', 'login-a');
    const accountB = quantySessionKey('account-b', 'login-a');
    store.activate(accountA);
    store.activate(accountB);
    expect(store.update(accountA, (cur) => ({ ...cur, turns: [turn('late')] }))).toBe(false);
    expect(store.clear(accountA)).toBe(false);
    expect(store.snapshot(accountB).turns).toEqual([]);
  });

  it('starts clean for a new sign-in of the same account', () => {
    const store = createQuantySessionStore<QuantyChatTurn>();
    const first = quantySessionKey('account-a', 'token-1');
    const second = quantySessionKey('account-a', 'token-2');
    expect(first).not.toBe(second);
    store.activate(first);
    store.update(first, (cur) => ({ ...cur, turns: [turn('a1')] }));
    store.activate(second);
    expect(store.snapshot(second).turns).toEqual([]);
  });

  it('keys by account and sign-in, never by thread or module', () => {
    expect(quantySessionKey('a', 't')).toBe(quantySessionKey(' a ', ' t '));
    expect(quantySessionKey('a', 't')).not.toBe(quantySessionKey('b', 't'));
    expect(quantySessionKey(undefined, 't')).toBe('default::t');
    expect(quantySessionKey('a', null)).toBe('a::signed-out');
  });

  it('notifies subscribers on update, clear and reset, and stops after unsubscribe', () => {
    const store = createQuantySessionStore<QuantyChatTurn>();
    const key = quantySessionKey('a', 't');
    let calls = 0;
    const off = store.subscribe(() => { calls += 1; });
    store.activate(key);
    expect(calls).toBe(0);
    store.update(key, (cur) => ({ ...cur, turns: [turn('x')] }));
    store.clear(key);
    store.reset();
    expect(calls).toBe(3);
    expect(store.currentKey()).toBeNull();
    expect(store.snapshot(key).turns).toEqual([]);
    off();
    store.activate(key);
    store.update(key, (cur) => ({ ...cur, turns: [turn('y')] }));
    expect(calls).toBe(3);
  });

  it('returns a stable snapshot between writes (required by useSyncExternalStore)', () => {
    const store = createQuantySessionStore<QuantyChatTurn>();
    const key = quantySessionKey('a', 't');
    store.activate(key);
    expect(store.snapshot(key)).toBe(store.snapshot(key));
    expect(store.snapshot('other')).toBe(store.snapshot('another'));
  });

  it('issues unique turn ids across drawer remounts', () => {
    expect(nextQuantyTurnId()).not.toBe(nextQuantyTurnId());
  });
});

describe('Quanty retry and request history', () => {
  const user = (id: string, thread?: string) => turn(id, { thread: thread ? { threadId: thread, subject: thread } : null });
  const assistant = (id: string) => turn(id, { role: 'assistant' });
  const error = (id: string) => turn(id, { role: 'assistant', error: true });

  it('never sends error or stopped placeholders back as assistant messages', () => {
    const history = [user('u1'), error('e1'), user('u2'), turn('s', { role: 'assistant', error: true, stopped: true })];
    expect(requestMessages(history)).toEqual([
      { role: 'user', content: 'u1' },
      { role: 'user', content: 'u2' },
    ]);
  });

  it('retry drops the failed prompt and its error so the prompt is not duplicated', () => {
    const history = [user('u1'), assistant('a1'), user('u2'), error('e2')];
    const base = retryBase(history);
    expect(base.map((t) => t.id)).toEqual(['u1', 'a1']);
    expect([...base, user('u2-again')].filter((t) => t.content === 'u2')).toHaveLength(0);
  });

  it('retry after Stop removes the stopped note and the stopped prompt', () => {
    const history = [user('u1'), assistant('a1'), user('u2'), turn('stop', { role: 'assistant', error: true, stopped: true })];
    expect(retryBase(history).map((t) => t.id)).toEqual(['u1', 'a1']);
  });

  it('retry tolerates an unanswered prompt, consecutive errors and empty history', () => {
    expect(retryBase([user('u1'), assistant('a1'), user('u2')]).map((t) => t.id)).toEqual(['u1', 'a1']);
    expect(retryBase([user('u1'), error('e1'), error('e2')])).toEqual([]);
    expect(retryBase([])).toEqual([]);
    expect(retryBase([assistant('a1')]).map((t) => t.id)).toEqual(['a1']);
  });
});

describe('Quanty placement transitions', () => {
  it('overlay is a modal dialog with a trap; dock is a non-modal region where the panel owns Escape', () => {
    expect(panelMode(false)).toEqual({ role: 'dialog', modal: true, trapFocus: true, panelOwnsEscape: false });
    expect(panelMode(true)).toEqual({ role: 'region', modal: false, trapFocus: false, panelOwnsEscape: true });
  });

  it('overlay to dock: the trap and aria-modal are released and Escape moves to the panel', () => {
    const before = panelMode(false);
    const after = panelMode(true);
    expect(before.trapFocus && !after.trapFocus).toBe(true);
    expect(before.modal && !after.modal).toBe(true);
    expect(!before.panelOwnsEscape && after.panelOwnsEscape).toBe(true);
  });

  it('dock to overlay: the trap, aria-modal and the document Escape handler come back', () => {
    const before = panelMode(true);
    const after = panelMode(false);
    expect(!before.trapFocus && after.trapFocus).toBe(true);
    expect(!before.modal && after.modal).toBe(true);
    expect(before.panelOwnsEscape && !after.panelOwnsEscape).toBe(true);
  });

  it('puts focus back on the control used inside the panel, and only when it is still there', () => {
    const inside = { isConnected: true };
    const detached = { isConnected: false };
    expect(focusToRestore(inside, () => true)).toBe(inside);
    expect(focusToRestore(null, () => true)).toBeNull();
    expect(focusToRestore(detached, () => true)).toBeNull();
    expect(focusToRestore(inside, () => false)).toBeNull();
  });
});

describe('Quanty review cards after the panel closes', () => {
  const asst = (id: string, extra: Partial<QuantyChatTurn> = {}): QuantyChatTurn => turn(id, { role: 'assistant', ...extra });
  const cleanup = asst('c1', { intent: 'cleanup', approvalId: 'p', candidates: [{ threadId: 't', subject: 's', sender: 'x', lastMessageAt: '2027-01-01T00:00:00Z' }] });

  it('renders cards only for turns created while this panel instance is open', () => {
    expect(staleReviewCards(cleanup, new Set(['c1']))).toBe(false);
    // After close and reopen the live set is empty: the write must not be offered a second time.
    expect(staleReviewCards(cleanup, new Set())).toBe(true);
    expect(staleReviewCards(asst('m1', { intent: 'meeting' }), new Set())).toBe(true);
    expect(staleReviewCards(asst('r1', { intent: 'reply-file' }), new Set())).toBe(true);
    expect(staleReviewCards(asst('e1', { detectedEvents: [{ title: 'x', dateHint: '' }] }), new Set())).toBe(true);
  });

  it('plain replies, errors, user turns and empty previews are never stale', () => {
    expect(staleReviewCards(asst('p1'), new Set())).toBe(false);
    expect(staleReviewCards(asst('p2', { intent: 'today' }), new Set())).toBe(false);
    expect(staleReviewCards(asst('p3', { intent: 'cleanup', candidates: [] }), new Set())).toBe(false);
    expect(staleReviewCards(asst('p4', { intent: 'meeting', error: true }), new Set())).toBe(false);
    expect(staleReviewCards(turn('u1', { intent: 'meeting' }), new Set())).toBe(false);
  });
});

describe('Quanty store release on unmount', () => {
  it('keeps the session while signed in (Strict Mode replay or remount) and wipes it on sign-out', () => {
    const store = createQuantySessionStore<QuantyChatTurn>();
    const key = quantySessionKey('a', 't');
    store.activate(key);
    store.update(key, (cur) => ({ ...cur, turns: [turn('keep')] }));
    releaseQuantySession(store, true);
    expect(store.snapshot(key).turns.map((t) => t.id)).toEqual(['keep']);
    releaseQuantySession(store, false);
    expect(store.currentKey()).toBeNull();
    expect(store.snapshot(key).turns).toEqual([]);
  });

  it('a different account replaces the store through activate, not through unmount', () => {
    const store = createQuantySessionStore<QuantyChatTurn>();
    const a = quantySessionKey('a', 't');
    const b = quantySessionKey('b', 't');
    store.activate(a);
    store.update(a, (cur) => ({ ...cur, turns: [turn('a1')] }));
    store.activate(b);
    releaseQuantySession(store, true);
    expect(store.currentKey()).toBe(b);
    expect(store.snapshot(a).turns).toEqual([]);
  });
});

describe('Quanty thread context and approvals', () => {
  it('marks a context change only when the user asks about a different thread', () => {
    const t = (id: string, thread: string | null): QuantyChatTurn => turn(id, { thread: thread ? { threadId: thread, subject: thread } : null });
    const history: QuantyChatTurn[] = [
      t('u1', 'thread-1'), turn('a1', { role: 'assistant' }),
      t('u2', 'thread-1'), turn('a2', { role: 'assistant' }),
      t('u3', 'thread-2'), turn('a3', { role: 'assistant' }),
      t('u4', null),
    ];
    expect(history.map((_, i) => contextChanged(history, i))).toEqual([false, false, false, false, true, false, true]);
  });

  it('stops offering a cleanup approval one minute before the server expires it', () => {
    const base = { approvalId: 'preview-1', createdAt: 1_000 };
    expect(liveApprovalId(base, 1_000)).toBe('preview-1');
    expect(liveApprovalId(base, 1_000 + CLEANUP_APPROVAL_UI_MS - 1)).toBe('preview-1');
    expect(liveApprovalId(base, 1_000 + CLEANUP_APPROVAL_UI_MS)).toBeUndefined();
    expect(liveApprovalId({ createdAt: 1_000 }, 1_000)).toBeUndefined();
    expect(liveApprovalId({ approvalId: 'preview-2' }, 9e15)).toBe('preview-2');
  });
});
