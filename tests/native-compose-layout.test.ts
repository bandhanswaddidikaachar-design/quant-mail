import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HEADER_GAP,
  MIN_TOUCH_TARGET,
  composeHeaderTopPadding,
  composeKeyboardStrategy,
  composeSideInsets,
  dockedKeyboardTop,
  keyboardOverlap,
} from '../apps/mobile/src/lib/compose-layout.js';

const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('composer header inset', () => {
  it('clears the Android status bar and cutout with the real inset', () => {
    expect(composeHeaderTopPadding(24)).toBe(24 + HEADER_GAP);
    expect(composeHeaderTopPadding(47.6)).toBe(56);
    expect(composeHeaderTopPadding(0)).toBe(HEADER_GAP);
  });

  it('does not double the notch inside the iOS modal sheet, but adds it when presented full screen', () => {
    expect(composeHeaderTopPadding(0)).toBe(HEADER_GAP);
    expect(composeHeaderTopPadding(59)).toBe(59 + HEADER_GAP);
  });

  it('ignores negative, missing or non-finite insets', () => {
    for (const bad of [-10, NaN, Infinity, undefined as unknown as number]) {
      expect(composeHeaderTopPadding(bad)).toBe(HEADER_GAP);
    }
  });

  it('keeps landscape side insets non-negative', () => {
    expect(composeSideInsets({ left: 47, right: 0 })).toEqual({ left: 47, right: 0 });
    expect(composeSideInsets({ left: -3, right: NaN })).toEqual({ left: 0, right: 0 });
  });
});

describe('composer keyboard avoidance', () => {
  it('pads on iOS and relies on window resize elsewhere', () => {
    expect(composeKeyboardStrategy('ios')).toBe('overlap');
    expect(composeKeyboardStrategy('android')).toBe('resize');
    expect(composeKeyboardStrategy('web')).toBe('resize');
  });

  it('takes only a docked, visible keyboard frame', () => {
    expect(dockedKeyboardTop({ screenY: 508, height: 336, width: 390 }, 390, 844)).toBe(508);
    expect(dockedKeyboardTop(null, 390, 844)).toBeNull();
    // Hidden: native reports the frame parked at the bottom edge or with zero height.
    expect(dockedKeyboardTop({ screenY: 844, height: 336, width: 390 }, 390, 844)).toBeNull();
    expect(dockedKeyboardTop({ screenY: 508, height: 0, width: 390 }, 390, 844)).toBeNull();
    // iPad floating keyboard is narrower than the window and covers nothing at the bottom.
    expect(dockedKeyboardTop({ screenY: 400, height: 300, width: 500 }, 820, 1180)).toBeNull();
    expect(dockedKeyboardTop({ screenY: NaN, height: 300, width: 820 }, 820, 1180)).toBeNull();
    expect(dockedKeyboardTop({ screenY: 400, height: 300, width: 820 }, 820, 1180)).toBeNull();
  });

  it('computes the overlap against the container position in the window, not the screen height', () => {
    // Full-height iPhone sheet container ends at the bottom edge.
    expect(keyboardOverlap(844, 508)).toBe(336);
    // A tall iPad page sheet ends above the bottom edge, so less of it is covered.
    expect(keyboardOverlap(1100, 880)).toBe(220);
    // Keyboard hidden or lower than the container: no padding.
    expect(keyboardOverlap(844, null)).toBe(0);
    expect(keyboardOverlap(600, 700)).toBe(0);
    expect(keyboardOverlap(NaN, 500)).toBe(0);
  });

  it('exposes the 44pt touch target constant', () => {
    expect(MIN_TOUCH_TARGET).toBe(44);
  });
});

describe('composer source guards', () => {
  const screen = source('../apps/mobile/src/screens/ComposeScreen.tsx');
  const toolbar = source('../apps/mobile/src/components/compose/FormattingToolbar.tsx');

  it('uses real safe-area insets instead of a fixed top constant', () => {
    expect(screen).toContain("from 'react-native-safe-area-context'");
    expect(screen).toContain('useSafeAreaInsets()');
    expect(screen).not.toContain('spacing.quad');
    expect(screen).toMatch(/<SafeAreaProvider>\s*<ComposeEditor[^>]+\/>\s*<\/SafeAreaProvider>/);
    expect(screen).toContain('composeHeaderTopPadding(insets.top)');
  });

  it('does not rely on the sheet-blind KeyboardAvoidingView', () => {
    expect(screen).not.toContain('<KeyboardAvoidingView');
    expect(screen).not.toMatch(/import[^;]*KeyboardAvoidingView/);
    expect(screen).toContain('keyboardWillChangeFrame');
  });

  it('has exactly one Attach entry point and one toolbar', () => {
    expect(screen.match(/onAttach=/g)).toHaveLength(1);
    expect(screen).not.toContain('accessibilityLabel="Attach"');
    expect(screen).not.toContain('styles.extrasBar');
    expect(screen.match(/<FormattingToolbar/g)).toHaveLength(1);
    expect(toolbar.match(/label="Attach"/g)).toHaveLength(1);
    expect(toolbar).toContain('accessibilityRole="toolbar"');
  });

  it('keeps every former action reachable from the merged toolbar', () => {
    for (const label of ['Schedule send', 'Available times', 'Insert signature', 'Mark as high importance']) {
      expect(screen).toContain(label);
    }
    for (const label of ['Show text formatting', 'Hide text formatting', 'Bold', 'Italic', 'Underline', 'Bulleted list',
      'Numbered list', 'Insert link', 'Hide keyboard']) {
      expect(toolbar).toContain(label);
    }
    expect(screen).toContain('Open Quanty AI assistant');
    expect(screen).toContain('Insert template');
  });

  it('sizes toolbar controls to the 44pt minimum with no 36pt leftovers', () => {
    expect(toolbar).toContain('MIN_TOUCH_TARGET');
    expect(toolbar).not.toMatch(/height:\s*36\b/);
    expect(screen).toContain('MIN_TOUCH_TARGET');
  });

  it('retains the autosave, send validation and offline outbox paths', () => {
    for (const marker of ['enqueueOutboxItem(outboxPayload)', 'skipSubjectCheck', 'AUTOSAVE_DELAY_MS = 1500', 'await saveChain.current;']) {
      expect(screen).toContain(marker);
    }
  });
});
