import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { previousStep } from '../apps/mobile/src/lib/auth-navigation.js';

const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const onboarding = source('../apps/mobile/src/screens/OnboardingScreen.tsx');

describe('onboarding keyboard handling', () => {
  it('pads on iOS and leaves Android to the resize-mode window', () => {
    expect(onboarding).toContain('<KeyboardAvoidingView');
    expect(onboarding).toContain("behavior={Platform.OS === 'ios' ? 'padding' : undefined}");
    expect(onboarding).not.toContain("'padding' : 'height'");
  });

  it('lets the form dismiss the keyboard while keeping handled taps working', () => {
    const scroll = onboarding.slice(onboarding.indexOf('<ScrollView'), onboarding.indexOf('</ScrollView>'));
    expect(scroll).toContain('keyboardShouldPersistTaps="handled"');
    expect(scroll).toContain("keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}");
  });

  it('lets every Field choose its return key and uses terminal keys where a step ends', () => {
    expect(onboarding).toMatch(/returnKeyType\?: string;/);
    expect(onboarding).toMatch(/returnKeyType = 'next'/);
    expect(onboarding).toContain('returnKeyType={returnKeyType}');
    expect(onboarding).not.toContain('returnKeyType="next"');
    for (const marker of [
      'returnKeyType="go"',
      'returnKeyType="done"',
    ]) {
      expect(onboarding).toContain(marker);
    }
    // Single-field and final-pair steps should not advertise "next".
    expect(onboarding).toContain('trailing={reveal}\n              returnKeyType="go"');
    expect(onboarding).toContain('trailing={reveal}\n              returnKeyType="done"');
    expect(onboarding).toContain('autoFocus={false}\n              returnKeyType="done"');
  });
});

describe('onboarding top bar accessibility', () => {
  const topbar = onboarding.slice(
    onboarding.indexOf('<View style={[styles.topbar'),
    onboarding.indexOf('<ScrollView'),
  );

  it('removes the Back control from the tree on the first step instead of hiding it visually', () => {
    expect(topbar).toMatch(/\{previous \? \(/);
    expect(topbar).toContain('accessibilityLabel="Back"');
    expect(topbar).not.toContain('styles.hidden');
    expect(onboarding).not.toMatch(/hidden:\s*\{\s*opacity:\s*0\s*\}/);
  });

  it('only renders Back when the flow has a previous step', () => {
    const blank = { origin: 'identifier', signinIdentifier: '', recoveryIdentifier: '' } as const;
    expect(previousStep('welcome', blank)).toBeUndefined();
    expect(previousStep('su-done', blank)).toBeUndefined();
    expect(previousStep('signin-id', blank)).toBe('welcome');
    expect(topbar).toContain('onPress={back}');
    expect(topbar).toContain('disabled={busy}');
  });

  it('announces whether the help panel is expanded', () => {
    expect(topbar).toContain('accessibilityLabel="Help"');
    expect(topbar).toContain('accessibilityState={{ expanded: helpOpen }}');
  });
});

describe('onboarding authentication wiring is unchanged', () => {
  const signinId = onboarding.slice(
    onboarding.indexOf('const submitSigninId = () => {'),
    onboarding.indexOf('const submitSigninPassword ='),
  );

  it('keeps the sign-in identifier step local and validation-only', () => {
    expect(signinId).toContain('isUsableIdentifier(identifier)');
    expect(signinId).toContain("setError('Enter your QuantMail address, username or email.')");
    expect(signinId).toContain("go('signin-password')");
    expect(signinId).not.toContain('apiClient');
    expect(signinId).not.toContain('fetch(');
  });

  it('still performs real password and TOTP sign-in through the API client', () => {
    expect(onboarding).toContain('await apiClient.login(identifier.trim().toLowerCase(), loginPassword);');
    expect(onboarding).toContain('await apiClient.login(identifier.trim().toLowerCase(), loginPassword, codeTrimmed);');
    expect(onboarding).toContain('await apiClient.startSession(session);');
  });

  it('keeps the real recovery and signup calls wired', () => {
    for (const call of [
      'await forgotPassword(id)',
      'await resetPassword({',
      'await apiClient.checkHandle(cleanHandle)',
      'await apiClient.startSignup(email)',
      'await apiClient.verifySignup(recoveryEmail, code)',
      'await apiClient.completeSignup({',
      'await signInWithQuantId()',
    ]) {
      expect(onboarding).toContain(call);
    }
  });

  it('keeps Back routed through previousStep and recoveryExit', () => {
    expect(onboarding).toContain('const previous = previousStep(step, recoveryContext);');
    expect(onboarding).toContain('const exit = recoveryExit(recoveryContext);');
    expect(onboarding).toContain('if (!previous) return false;');
  });
});
