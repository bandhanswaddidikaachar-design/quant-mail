import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Source-level regression guards for keyboard reachability on Settings keyboard screens:
// FeedbackSheetModal is the only target that renders inside a Modal; SignatureScreen and
// AutoRepliesScreen already inherit SubScreenShell's KeyboardAvoidingView + ScrollView.
const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const feedback = source('../apps/mobile/src/components/settings/FeedbackSheetModal.tsx');
const signature = source('../apps/mobile/src/screens/settings/SignatureScreen.tsx');
const autoReplies = source('../apps/mobile/src/screens/settings/AutoRepliesScreen.tsx');
const shell = source('../apps/mobile/src/screens/settings/SubScreenShell.tsx');

describe('settings keyboard reachability', () => {
  it('keeps the FeedbackSheetModal content inside a keyboard-avoiding container', () => {
    expect(feedback).toContain("KeyboardAvoidingView");
    expect(feedback).toContain("behavior={Platform.OS === 'ios' ? 'padding' : undefined}");
    // The modal body and ScrollView live between the KAV open/close tags.
    const kavStart = feedback.indexOf('<KeyboardAvoidingView');
    const kavEnd = feedback.lastIndexOf('</KeyboardAvoidingView>');
    const scrollStart = feedback.indexOf('<ScrollView');
    const scrollEnd = feedback.indexOf('</ScrollView>');
    expect(kavStart).toBeGreaterThan(-1);
    expect(kavEnd).toBeGreaterThan(kavStart);
    expect(scrollStart).toBeGreaterThan(kavStart);
    expect(scrollEnd).toBeGreaterThan(scrollStart);
    expect(scrollEnd).toBeLessThan(kavEnd);
  });

  it('keeps the feedback body input scrollable and tappable with the keyboard open', () => {
    expect(feedback).toContain('keyboardShouldPersistTaps="handled"');
    expect(feedback).toContain("keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}");
    expect(feedback).toContain('autoFocus');
    expect(feedback).toContain('accessibilityLabel="Feedback message"');
    expect(feedback).toContain('paddingBottom: insets.bottom + spacing.xxl');
  });

  it('renders Signature and Auto replies through SubScreenShell keyboard avoidance', () => {
    expect(signature).toContain('<SubScreenShell');
    expect(autoReplies).toContain('<SubScreenShell');
    expect(shell).toContain('<KeyboardAvoidingView');
    expect(shell).toContain("behavior={Platform.OS === 'ios' ? 'padding' : undefined}");
    expect(shell).toContain('<ScrollView');
    expect(shell).toContain('keyboardShouldPersistTaps="handled"');
  });

  it('keeps the multiline signature field and auto-reply fields labelled and inside the shell', () => {
    expect(signature).toContain('multiline');
    expect(signature).toContain('accessibilityLabel="Signature text"');
    expect(signature).toContain('</SubScreenShell>');
    expect(autoReplies).toContain('accessibilityLabel="Start time"');
    expect(autoReplies).toContain('accessibilityLabel="End time"');
    expect(autoReplies).toContain('accessibilityLabel="Internal reply message"');
    expect(autoReplies).toContain('accessibilityLabel="External reply message"');
    expect(autoReplies).toContain('</SubScreenShell>');
  });
});
