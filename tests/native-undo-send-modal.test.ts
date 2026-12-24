import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  UNDO_SEND_BASE_OPTIONS,
  UNDO_SEND_DEFAULT_SECONDS,
  UNDO_SEND_MAX_SECONDS,
  UNDO_SEND_MIN_SECONDS,
  isValidUndoSendSeconds,
  normalizeUndoSendSeconds,
  selectionForUndoSend,
  undoSendOptionLabel,
  undoSendOptions,
} from '../apps/mobile/src/lib/undo-send-options.js';

const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('undo send options', () => {
  it('offers every web duration (0/5/10/20/30/45/60) in ascending order', () => {
    expect([...UNDO_SEND_BASE_OPTIONS]).toEqual([0, 5, 10, 20, 30, 45, 60]);
    expect(UNDO_SEND_DEFAULT_SECONDS).toBe(5);
    expect(UNDO_SEND_MIN_SECONDS).toBe(0);
    expect(UNDO_SEND_MAX_SECONDS).toBe(60);
    for (const seconds of UNDO_SEND_BASE_OPTIONS) {
      expect(isValidUndoSendSeconds(seconds)).toBe(true);
    }
  });

  it('accepts integer seconds in the server range 0..60', () => {
    for (const good of [0, 1, 5, 20, 37, 45, 60]) {
      expect(isValidUndoSendSeconds(good)).toBe(true);
      expect(normalizeUndoSendSeconds(good)).toBe(good);
    }
  });

  it('rejects non-integers, out-of-range values and non-numbers', () => {
    for (const bad of [undefined, null, '5', '', NaN, Infinity, -1, 61, 5.5, {}, []]) {
      expect(isValidUndoSendSeconds(bad)).toBe(false);
      expect(normalizeUndoSendSeconds(bad)).toBe(UNDO_SEND_DEFAULT_SECONDS);
    }
  });

  it('keeps a valid custom current duration as a sorted, de-duplicated option', () => {
    expect(undoSendOptions(undefined)).toEqual([0, 5, 10, 20, 30, 45, 60]);
    expect(undoSendOptions(90)).toEqual([0, 5, 10, 20, 30, 45, 60]);
    expect(undoSendOptions(45)).toEqual([0, 5, 10, 20, 30, 45, 60]);
    expect(undoSendOptions(0)).toEqual([0, 5, 10, 20, 30, 45, 60]);
    expect(undoSendOptions(60)).toEqual([0, 5, 10, 20, 30, 45, 60]);
    expect(undoSendOptions(37)).toEqual([0, 5, 10, 20, 30, 37, 45, 60]);
    expect(undoSendOptions(1)).toEqual([0, 1, 5, 10, 20, 30, 45, 60]);
    expect(undoSendOptions(37)).not.toBe(undoSendOptions(37));
  });

  it('labels Off and seconds like the web Settings picker', () => {
    expect(undoSendOptionLabel(0)).toBe('Off');
    expect(undoSendOptionLabel(1)).toBe('1 second');
    expect(undoSendOptionLabel(5)).toBe('5 seconds');
    expect(undoSendOptionLabel(45)).toBe('45 seconds');
    expect(undoSendOptionLabel(60)).toBe('60 seconds');
  });
});

describe('undo send selection (no write on current/invalid)', () => {
  it('returns null for the current value so tapping it cannot rewrite prefs', () => {
    expect(selectionForUndoSend(5, 5)).toBeNull();
    expect(selectionForUndoSend(45, 45)).toBeNull();
    expect(selectionForUndoSend(60, 60)).toBeNull();
    expect(selectionForUndoSend(37, 37)).toBeNull();
    expect(selectionForUndoSend(0, 0)).toBeNull();
  });

  it('treats Off (0) as a real selection unless Off is already current', () => {
    expect(selectionForUndoSend(5, 0)).toBe(0);
    expect(selectionForUndoSend(45, 0)).toBe(0);
    expect(selectionForUndoSend(0, 5)).toBe(5);
  });

  it('returns the chosen valid duration when it differs from current', () => {
    expect(selectionForUndoSend(5, 10)).toBe(10);
    expect(selectionForUndoSend(5, 60)).toBe(60);
    expect(selectionForUndoSend(37, 45)).toBe(45);
    expect(selectionForUndoSend(45, 7)).toBe(7);
  });

  it('normalizes invalid current like the modal default before comparing', () => {
    expect(selectionForUndoSend(90, 5)).toBeNull();
    expect(selectionForUndoSend(undefined, 5)).toBeNull();
    expect(selectionForUndoSend(90, 10)).toBe(10);
  });

  it('returns null for invalid options', () => {
    expect(selectionForUndoSend(5, 61)).toBeNull();
    expect(selectionForUndoSend(5, -1)).toBeNull();
    expect(selectionForUndoSend(5, 5.5)).toBeNull();
    expect(selectionForUndoSend(5, NaN)).toBeNull();
  });
});

describe('UndoSendModal contract', () => {
  const modal = source('../apps/mobile/src/components/settings/UndoSendModal.tsx');

  it('exports the props contract used by SettingsScreen', () => {
    expect(modal).toContain('export interface UndoSendModalProps');
    expect(modal).toContain('visible: boolean;');
    expect(modal).toContain('current: number;');
    expect(modal).toContain('onClose: () => void;');
    expect(modal).toContain('onSelect: (seconds: number) => void;');
    expect(modal).toContain('export function UndoSendModal(');
  });

  it('uses a real Modal sheet instead of Alert and dismisses via onRequestClose', () => {
    expect(modal).toContain('<Modal');
    expect(modal).toContain('onRequestClose={onClose}');
    expect(modal).not.toContain('Alert.alert');
    expect(modal).not.toContain('import { Alert');
  });

  it('renders options from the shared list with radio semantics, Check and Current badge', () => {
    expect(modal).toContain('undoSendOptions(current)');
    expect(modal).toContain('undoSendOptionLabel(seconds)');
    expect(modal).toContain('accessibilityRole="radiogroup"');
    expect(modal).toContain('accessibilityRole="radio"');
    expect(modal).toContain('accessibilityState={{ checked: selected }}');
    expect(modal).toContain('Current');
    expect(modal).toContain('<Check ');
  });

  it('scrolls the option list and exposes Close and Cancel without writing', () => {
    expect(modal).toContain('<ScrollView');
    expect(modal).toContain('<SheetHeader title="Undo send" onClose={onClose} />');
    expect(modal).toContain('accessibilityLabel="Cancel"');
    expect(modal).toContain('onPress={onClose}');
    expect(modal).toContain('selectionForUndoSend(current, seconds)');
  });
});
