/**
 * Shared unsaved-changes back guard for Settings sub-screens that edit a draft.
 * The header chevron and Android hardware Back (via SettingsScreen's page back gate) run the same
 * rule from lib/settings-unsaved.ts: clean closes, saving blocks, dirty asks before discarding.
 */

import { useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { PageBackGuard, unsavedBackDecision } from '../../lib/settings-unsaved';

export type RegisterBackGuard = (guard: PageBackGuard | null) => () => void;

export interface UnsavedBackGuardOptions {
  dirty: boolean;
  /** Read synchronously, so pass the in-flight ref rather than React state. */
  savingRef: { current: boolean };
  onBack: () => void;
  onSave: () => void | Promise<void>;
  message: string;
  registerBackGuard?: RegisterBackGuard;
}

/** Returns requestBack for the header chevron. */
export function useUnsavedBackGuard(options: UnsavedBackGuardOptions): () => void {
  const latest = useRef(options);
  latest.current = options;
  const promptOpen = useRef(false);

  /** True when back was consumed (blocked while saving, or a discard prompt is shown). */
  const guardRef = useRef<PageBackGuard>(() => {
    const o = latest.current;
    const decision = unsavedBackDecision({ dirty: o.dirty, saving: o.savingRef.current });
    if (decision === 'close') return false;
    if (decision === 'block' || promptOpen.current) return true;
    promptOpen.current = true;
    const done = () => {
      promptOpen.current = false;
    };
    Alert.alert(
      'Discard changes?',
      o.message,
      [
        { text: 'Keep editing', style: 'cancel', onPress: done },
        {
          text: 'Discard',
          style: 'destructive',
          onPress: () => {
            done();
            latest.current.onBack();
          },
        },
        {
          text: 'Save',
          onPress: () => {
            done();
            void latest.current.onSave();
          },
        },
      ],
      { cancelable: true, onDismiss: done },
    );
    return true;
  });

  const register = options.registerBackGuard;
  useEffect(() => register?.(guardRef.current), [register]);

  return () => {
    if (!guardRef.current()) latest.current.onBack();
  };
}
