import { describe, expect, it, vi } from 'vitest';
import {
  createPageBackGate,
  signatureDraftDirty,
  signatureDraftFromPrefs,
  unsavedBackDecision,
} from '../apps/mobile/src/lib/settings-unsaved.js';

describe('settings sub-screen back gate (#935)', () => {
  it('closes directly when no page guard is registered (unrelated settings pages unchanged)', () => {
    const gate = createPageBackGate();
    const close = vi.fn();
    gate.request(close);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps the page open when the guard consumes Back', () => {
    const gate = createPageBackGate();
    const close = vi.fn();
    gate.register(() => true);
    gate.request(close);
    expect(close).not.toHaveBeenCalled();
  });

  it('closes when the guard lets Back through', () => {
    const gate = createPageBackGate();
    const close = vi.fn();
    const guard = vi.fn(() => false);
    gate.register(guard);
    gate.request(close);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('cleanup removes only its own guard, so a stale unmount cannot drop a newer guard', () => {
    const gate = createPageBackGate();
    const close = vi.fn();
    const cleanupOld = gate.register(() => true);
    gate.register(() => true);
    cleanupOld();
    gate.request(close);
    expect(close).not.toHaveBeenCalled();
  });

  it('after the page unmounts, Back no longer runs its guard', () => {
    const gate = createPageBackGate();
    const close = vi.fn();
    const guard = vi.fn(() => true);
    const cleanup = gate.register(guard);
    cleanup();
    gate.request(close);
    expect(guard).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('unsavedBackDecision', () => {
  it('closes a clean page', () => {
    expect(unsavedBackDecision({ dirty: false, saving: false })).toBe('close');
  });
  it('asks before discarding a dirty draft', () => {
    expect(unsavedBackDecision({ dirty: true, saving: false })).toBe('confirm');
  });
  it('blocks Back while a save is in flight, dirty or not', () => {
    expect(unsavedBackDecision({ dirty: true, saving: true })).toBe('block');
    expect(unsavedBackDecision({ dirty: false, saving: true })).toBe('block');
  });
  it('a failed save leaves the draft dirty, so Back asks again', () => {
    // SignatureScreen keeps its draft on failure; once saving ends the decision is confirm again.
    expect(unsavedBackDecision({ dirty: true, saving: false })).toBe('confirm');
  });
});

describe('signature draft', () => {
  it('reads the same initial values the screen shows', () => {
    expect(signatureDraftFromPrefs({})).toEqual({ signature: '', enabled: false });
    expect(signatureDraftFromPrefs({ signature: 'Best', signatureEnabled: true })).toEqual({
      signature: 'Best',
      enabled: true,
    });
    expect(signatureDraftFromPrefs({ signature: 42, signatureEnabled: 'yes' })).toEqual({
      signature: '',
      enabled: false,
    });
  });

  it('is dirty only when text or the toggle differs from the opened value', () => {
    const initial = signatureDraftFromPrefs({ signature: 'Best', signatureEnabled: true });
    expect(signatureDraftDirty(initial, { signature: 'Best', enabled: true })).toBe(false);
    expect(signatureDraftDirty(initial, { signature: 'Best,', enabled: true })).toBe(true);
    expect(signatureDraftDirty(initial, { signature: 'Best', enabled: false })).toBe(true);
    // Typing and then reverting is clean again: dirtiness compares to the baseline, not edit history.
    let draft = { signature: 'Best', enabled: true };
    draft = { ...draft, signature: `${draft.signature}!` };
    expect(signatureDraftDirty(initial, draft)).toBe(true);
    draft = { ...draft, signature: draft.signature.slice(0, -1) };
    expect(signatureDraftDirty(initial, draft)).toBe(false);
  });
});
