/**
 * QuantMail Mobile - Sign in and account creation (DESIGN.md section 3, AUTH-1..8).
 * One question per page, ported from the web AuthFlow. iOS uses a large left title and filled
 * fields; Android uses Material (outlined fields, pill buttons).
 *
 * A session exists only after the server returns a real token. Sign-in stores it right away;
 * account creation stores it when the user taps "Open inbox". Storing the token notifies the
 * root navigator, which switches to the app.
 */

import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, ChevronLeft, CircleHelp, Eye, EyeOff, Mail } from 'lucide-react-native';
import { ApiError, apiClient, AuthSessionResponse } from '../lib/api-client';
import { errorText } from '../lib/api-settings';
import { forgotPassword, rateLimitText, resetPassword } from '../lib/api-security';
import { isValidEmail } from '../lib/mail-utils';
import { signInWithQuantId } from '../lib/quantid-auth';
import { registerPushNotifications } from '../lib/push';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';

type Step =
  | 'welcome'
  | 'signin-id'
  | 'signin-password'
  | 'signin-totp'
  | 'reset-id'
  | 'reset-code'
  | 'su-handle'
  | 'su-email'
  | 'su-code'
  | 'su-name'
  | 'su-password'
  | 'su-done';

const QUANT_DOMAIN = 'quantmail.in';
const MIN_PASSWORD_LENGTH = 8;
const RESEND_SECONDS = 30;
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9._-]{1,28}[a-z0-9])$/;

const PREVIOUS: Partial<Record<Step, Step>> = {
  'signin-id': 'welcome',
  'signin-password': 'signin-id',
  'signin-totp': 'signin-password',
  'reset-id': 'signin-password',
  'reset-code': 'reset-id',
  'su-handle': 'welcome',
  'su-email': 'su-handle',
  'su-code': 'su-email',
  'su-name': 'su-code',
  'su-password': 'su-name',
};

const HELP: Record<Step, string> = {
  welcome: 'Create a free @quantmail.in address, or sign in if you already have one.',
  'signin-id': 'Enter your QuantMail address (name@quantmail.in), your username, or the email you signed up with.',
  'signin-password': 'Passwords are case sensitive.',
  'signin-totp': 'Enter the 6-digit code from your authenticator app, or one of your saved recovery codes.',
  'reset-id':
    'Enter your QuantMail address, your username, or the email you signed up with. We will send a code if an account matches.',
  'reset-code': 'The code expires after 15 minutes. Check your spam folder if it does not arrive.',
  'su-handle':
    'Your address can use 3 to 30 lowercase letters, numbers, dots, dashes or underscores. It must start and end with a letter or number.',
  'su-email': 'We send a one-time code to this email to confirm you are a real person. It becomes your recovery email.',
  'su-code': 'The code expires after 15 minutes. Check your spam folder, or go back and use a different email.',
  'su-name': 'This name appears as the sender name on mail you send.',
  'su-password': `Use at least ${MIN_PASSWORD_LENGTH} characters. Mixing letters, numbers and symbols makes it harder to guess.`,
  'su-done': 'Your mailbox is ready. You can add other mail accounts later from Settings.',
};

/** A message written for this screen, shown as-is. */
class FlowError extends Error {}

function normalizeHandle(value: string): string {
  return value.trim().replace(/^@/, '').replace(/@quantmail\.in$/i, '').toLowerCase();
}

function serverMessage(err: unknown): string {
  if (err instanceof FlowError) return err.message;
  const rateLimited = rateLimitText(err);
  if (rateLimited) return rateLimited;
  if (err instanceof ApiError) {
    if (err.code === 'INVALID_VERIFICATION_CODE') return 'That code is incorrect or has expired.';
    if (err.code === 'INVALID_EMAIL') return 'Enter a valid email address.';
    if (err.code === 'QUANT_ID_UNAVAILABLE') return 'QuantID sign-in is not available on this server. Sign in with password instead.';
    if (err.code === 'INVALID_GRANT') return 'QuantID sign-in expired or could not be verified. Please try again.';
    if (err.status >= 500) return 'QuantMail had a problem. Try again in a moment.';
  }
  return errorText(err, 'Something went wrong. Try again.');
}

export function OnboardingScreen(): React.ReactNode {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();

  const [step, setStep] = useState<Step>('welcome');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);

  const [identifier, setIdentifier] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');

  const [resetId, setResetId] = useState('');
  const [resetCode, setResetCode] = useState('');
  /** Ties the emailed code to the request that sent it; only the newest request's code works. */
  const [resetRequestId, setResetRequestId] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirm, setResetConfirm] = useState('');

  const [handle, setHandle] = useState('');
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [code, setCode] = useState('');
  const [verificationToken, setVerificationToken] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [resendIn, setResendIn] = useState(0);
  const [session, setSession] = useState<AuthSessionResponse | null>(null);

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = setTimeout(() => setResendIn((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendIn]);

  const go = (next: Step) => {
    setError(null);
    setHelpOpen(false);
    setShowPassword(false);
    setStep(next);
  };

  const previous = PREVIOUS[step];
  const back = () => {
    if (previous && !busy) go(previous);
  };

  // Android hardware back walks the flow instead of closing the app.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!previous) return false;
      if (!busy) go(previous);
      return true;
    });
    return () => sub.remove();
  }, [previous, busy]);

  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError(serverMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const cleanHandle = normalizeHandle(handle);
  const newAddress = `${cleanHandle}@${QUANT_DOMAIN}`;
  const signinChip = identifier.includes('@')
    ? identifier.trim().toLowerCase()
    : `${normalizeHandle(identifier)}@${QUANT_DOMAIN}`;
  const resetChip = resetId.includes('@')
    ? resetId.trim().toLowerCase()
    : `${normalizeHandle(resetId)}@${QUANT_DOMAIN}`;

  const submitSigninId = () => {
    if (!identifier.trim()) {
      setError('Enter your QuantMail address, username or email.');
      return;
    }
    go('signin-password');
  };

  const submitSigninPassword = () =>
    run(async () => {
      if (!loginPassword) throw new FlowError('Enter your password.');
      try {
        await apiClient.login(identifier.trim().toLowerCase(), loginPassword);
        setLoginPassword('');
        void registerPushNotifications();
      } catch (err) {
        if (err instanceof ApiError && err.code === 'TOTP_REQUIRED') {
          setTotpCode('');
          go('signin-totp');
          return;
        }
        if (err instanceof ApiError && (err.status === 401 || err.code === 'INVALID_CREDENTIALS')) {
          throw new FlowError('Your account or password is incorrect.');
        }
        throw err;
      }
    });

  const submitSigninTotp = () =>
    run(async () => {
      const codeTrimmed = totpCode.trim();
      if (!codeTrimmed) throw new FlowError('Enter your authenticator or recovery code.');
      try {
        await apiClient.login(identifier.trim().toLowerCase(), loginPassword, codeTrimmed);
        setTotpCode('');
        setLoginPassword('');
        void registerPushNotifications();
      } catch (err) {
        if (err instanceof ApiError && err.code === 'INVALID_TOTP') {
          throw new FlowError('That authenticator or recovery code is incorrect.');
        }
        if (err instanceof ApiError && (err.status === 401 || err.code === 'INVALID_CREDENTIALS')) {
          throw new FlowError('Your account or password is incorrect.');
        }
        throw err;
      }
    });

  const submitQuantIdSignIn = () =>
    run(async () => {
      const result = await signInWithQuantId();
      if (result.status === 'signed_in') {
        void registerPushNotifications();
      }
    });

  // --------------------------------------------------------------------------
  // Forgot password (code to the recovery email, then a new password)
  // --------------------------------------------------------------------------

  const startReset = () => {
    setResetId(identifier.trim());
    setResetCode('');
    setResetNewPassword('');
    setResetConfirm('');
    setResendIn(0);
    go('reset-id');
  };

  const sendResetCode = () =>
    run(async () => {
      const id = resetId.trim();
      if (!id) throw new FlowError('Enter your QuantMail address, username or email.');
      const { resetId: requestId } = await forgotPassword(id);
      setResetRequestId(requestId ?? '');
      setResetCode('');
      setResendIn(RESEND_SECONDS);
      if (step !== 'reset-code') go('reset-code');
    });

  const submitReset = () =>
    run(async () => {
      const id = resetId.trim();
      if (!id) throw new FlowError('Enter your QuantMail address, username or email.');
      if (resetCode.length !== 6) throw new FlowError('Enter the 6-digit code.');
      if (resetNewPassword.length < MIN_PASSWORD_LENGTH) {
        throw new FlowError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
      }
      if (resetNewPassword !== resetConfirm) throw new FlowError('The passwords do not match.');
      try {
        // Stores the returned session, so the app switches to the mailbox on success.
        await resetPassword({ identifier: id, resetId: resetRequestId, code: resetCode, newPassword: resetNewPassword });
        void registerPushNotifications();
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.code === 'INVALID_CODE') throw new FlowError('That code is wrong or has expired.');
          if (err.code === 'WEAK_PASSWORD') {
            throw new FlowError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
          }
        }
        throw err;
      }
      setResetCode('');
      setResetRequestId('');
      setResetNewPassword('');
      setResetConfirm('');
      Alert.alert('Password changed', 'You were signed out of your other devices.');
    });

  const submitHandle = () =>
    run(async () => {
      if (!HANDLE_RE.test(cleanHandle)) throw new FlowError(HELP['su-handle']);
      const result = await apiClient.checkHandle(cleanHandle);
      if (!result.available) throw new FlowError(`${newAddress} is taken. Try another address.`);
      go('su-email');
    });

  const sendCode = () =>
    run(async () => {
      const email = recoveryEmail.trim().toLowerCase();
      if (!isValidEmail(email)) throw new FlowError('Enter a valid email address.');
      if (email.endsWith(`@${QUANT_DOMAIN}`)) {
        throw new FlowError('Use an email you can already read, such as your Gmail or work address.');
      }
      await apiClient.startSignup(email);
      setCode('');
      setResendIn(RESEND_SECONDS);
      if (step !== 'su-code') go('su-code');
    });

  const submitCode = () =>
    run(async () => {
      if (code.length !== 6) throw new FlowError('Enter the 6-digit code.');
      const res = await apiClient.verifySignup(recoveryEmail, code);
      if (!res?.verificationToken) throw new FlowError('That code is incorrect or has expired.');
      setVerificationToken(res.verificationToken);
      go('su-name');
    });

  const submitName = () => {
    if (!firstName.trim()) {
      setError('Enter your first name.');
      return;
    }
    go('su-password');
  };

  const submitPassword = () =>
    run(async () => {
      if (password.length < MIN_PASSWORD_LENGTH) {
        throw new FlowError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
      }
      try {
        const result = await apiClient.completeSignup({
          verificationToken,
          handle: cleanHandle,
          displayName: `${firstName.trim()} ${lastName.trim()}`.trim(),
          password,
        });
        setPassword('');
        setSession(result);
        go('su-done');
      } catch (err) {
        if (err instanceof ApiError && err.code === 'INVALID_TOKEN') {
          setVerificationToken('');
          setStep('su-email');
          throw new FlowError('Your verification expired. Send a new code.');
        }
        if (err instanceof ApiError && err.code === 'HANDLE_UNAVAILABLE') {
          setStep('su-handle');
          throw new FlowError(`${newAddress} was just taken. Choose another address.`);
        }
        if (err instanceof ApiError && err.code === 'USER_EXISTS') {
          throw new FlowError('An account already uses that recovery email. Sign in instead.');
        }
        throw err;
      }
    });

  const openInbox = () =>
    run(async () => {
      if (!session) throw new FlowError('Your session was not created. Sign in with your new address.');
      await apiClient.startSession(session);
      void registerPushNotifications();
    });

  const chip =
    step === 'signin-password'
      ? signinChip
      : step === 'reset-id' || step === 'reset-code'
        ? resetChip
        : step === 'su-email' || step === 'su-code' || step === 'su-name' || step === 'su-password' || step === 'su-done'
          ? newAddress
          : null;

  const reveal = (
    <TouchableOpacity
      onPress={() => setShowPassword((v) => !v)}
      accessibilityRole="button"
      accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
      hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
      style={styles.trailing}
    >
      {showPassword ? <EyeOff size={20} color={colors.muted} /> : <Eye size={20} color={colors.muted} />}
    </TouchableOpacity>
  );

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={[styles.topbar, { paddingTop: insets.top + spacing.xs }]}>
        <TouchableOpacity
          onPress={back}
          disabled={!previous}
          accessibilityRole="button"
          accessibilityLabel="Back"
          style={[styles.iconBtn, !previous && styles.hidden]}
        >
          <ChevronLeft size={26} color={colors.text} />
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setHelpOpen((open) => !open)}
          accessibilityRole="button"
          accessibilityLabel="Help"
          style={styles.iconBtn}
        >
          <CircleHelp size={22} color={colors.text} />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + spacing.xl }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.brand}>
          <View style={styles.logo}>
            <Mail size={16} color={colors.headerText} />
          </View>
          <Text style={styles.wordmark}>QuantMail</Text>
        </View>

        {chip ? (
          <View style={styles.chip}>
            <Text style={styles.chipText} numberOfLines={1}>
              {chip}
            </Text>
          </View>
        ) : null}

        {helpOpen ? (
          <View style={styles.help} accessibilityRole="text">
            <Text style={styles.helpText}>{HELP[step]}</Text>
          </View>
        ) : null}

        {step === 'welcome' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Welcome to QuantMail
            </Text>
            <Text style={styles.helper}>Private, fast email with your own @{QUANT_DOMAIN} address.</Text>
            <ErrorLine message={error} />
            <View style={styles.stack}>
              <Primary label="Continue with QuantID" busy={busy} onPress={() => void submitQuantIdSignIn()} />
              <Text style={styles.ctaHint}>One tap with your QuantOS account — no password needed.</Text>
              <Secondary label="Sign in with password" disabled={busy} onPress={() => go('signin-id')} />
              <Secondary label="Create account" disabled={busy} onPress={() => go('su-handle')} />
            </View>
          </>
        ) : null}

        {step === 'signin-id' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Sign in
            </Text>
            <Field
              label="Email or username"
              value={identifier}
              onChangeText={setIdentifier}
              keyboardType="email-address"
              textContentType="username"
              autoComplete="username"
              onSubmitEditing={submitSigninId}
            />
            <ErrorLine message={error} />
            <LinkRow prefix="No account?" label="Create one!" onPress={() => go('su-handle')} />
            <View style={styles.stack}>
              <Primary label="Next" busy={busy} onPress={submitSigninId} />
              <Secondary label="Continue with QuantID" disabled={busy} onPress={() => void submitQuantIdSignIn()} />
            </View>
          </>
        ) : null}

        {step === 'signin-password' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Enter password
            </Text>
            <Field
              label="Password"
              value={loginPassword}
              onChangeText={setLoginPassword}
              secureTextEntry={!showPassword}
              textContentType="password"
              autoComplete="password"
              trailing={reveal}
              onSubmitEditing={() => void submitSigninPassword()}
            />
            <View style={styles.forgotRow}>
              <TouchableOpacity
                onPress={startReset}
                accessibilityRole="button"
                accessibilityLabel="Forgot password?"
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              >
                <Text style={styles.link}>Forgot password?</Text>
              </TouchableOpacity>
            </View>
            <ErrorLine message={error} />
            <Primary label="Sign in" busy={busy} onPress={() => void submitSigninPassword()} />
          </>
        ) : null}

        {step === 'signin-totp' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Two-factor verification
            </Text>
            <Text style={styles.helper}>
              Enter the 6-digit code from your authenticator app, or one of your saved recovery codes.
            </Text>
            <Field
              label="Authenticator or recovery code"
              value={totpCode}
              onChangeText={setTotpCode}
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
              code
              autoFocus
              onSubmitEditing={() => void submitSigninTotp()}
            />
            <ErrorLine message={error} />
            <Primary
              label="Verify & sign in"
              busy={busy}
              disabled={!totpCode.trim()}
              onPress={() => void submitSigninTotp()}
            />
          </>
        ) : null}

        {step === 'reset-id' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Reset your password
            </Text>
            <Text style={styles.helper}>
              We'll email a 6-digit code to the recovery email on your account.
            </Text>
            <Field
              label="Email or username"
              value={resetId}
              onChangeText={setResetId}
              keyboardType="email-address"
              textContentType="username"
              autoComplete="username"
              onSubmitEditing={() => void sendResetCode()}
            />
            <ErrorLine message={error} />
            <Primary label="Send code" busy={busy} onPress={() => void sendResetCode()} />
          </>
        ) : null}

        {step === 'reset-code' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Enter code
            </Text>
            <Text style={styles.helper}>
              If an account exists, we sent a code. It expires in 15 minutes. If you ask for a new code, use the one in the
              newest email.
            </Text>
            <Field
              label="Code"
              value={resetCode}
              onChangeText={(value) => setResetCode(value.replace(/\D/g, '').slice(0, 6))}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="sms-otp"
              maxLength={6}
              code
              autoFocus
              onSubmitEditing={() => void submitReset()}
            />
            <Field
              label="New password"
              value={resetNewPassword}
              onChangeText={setResetNewPassword}
              secureTextEntry={!showPassword}
              textContentType="newPassword"
              autoComplete="password-new"
              autoFocus={false}
              trailing={reveal}
            />
            <Text style={styles.small}>At least {MIN_PASSWORD_LENGTH} characters.</Text>
            <Field
              label="Confirm new password"
              value={resetConfirm}
              onChangeText={setResetConfirm}
              secureTextEntry={!showPassword}
              textContentType="newPassword"
              autoComplete="password-new"
              autoFocus={false}
              onSubmitEditing={() => void submitReset()}
            />
            <ErrorLine message={error} />
            <View style={styles.linkRow}>
              {resendIn > 0 ? (
                <Text style={styles.muted}>Resend code in {resendIn}s</Text>
              ) : (
                <TouchableOpacity
                  onPress={() => void sendResetCode()}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel="Resend code"
                >
                  <Text style={styles.link}>Resend code</Text>
                </TouchableOpacity>
              )}
            </View>
            <Primary
              label="Reset password"
              busy={busy}
              disabled={resetCode.length !== 6}
              onPress={() => void submitReset()}
            />
          </>
        ) : null}

        {step === 'su-handle' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Create your address
            </Text>
            <Text style={styles.helper}>This is the email address people will use to reach you.</Text>
            <Field
              label="New email"
              value={handle}
              onChangeText={(value) => setHandle(value.replace(/\s/g, '').toLowerCase())}
              suffix={`@${QUANT_DOMAIN}`}
              autoComplete="off"
              onSubmitEditing={() => void submitHandle()}
            />
            <ErrorLine message={error} />
            <LinkRow prefix="Already have an account?" label="Sign in" onPress={() => go('signin-id')} />
            <Primary label="Next" busy={busy} onPress={() => void submitHandle()} />
          </>
        ) : null}

        {step === 'su-email' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Add a recovery email
            </Text>
            <Text style={styles.helper}>We'll send a code to this email to confirm it's you.</Text>
            <Field
              label="Recovery email"
              value={recoveryEmail}
              onChangeText={setRecoveryEmail}
              keyboardType="email-address"
              textContentType="emailAddress"
              autoComplete="email"
              onSubmitEditing={() => void sendCode()}
            />
            <ErrorLine message={error} />
            <Primary label="Send code" busy={busy} onPress={() => void sendCode()} />
          </>
        ) : null}

        {step === 'su-code' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Enter code
            </Text>
            <Text style={styles.helper}>
              We sent a 6-digit code to <Text style={styles.strong}>{recoveryEmail.trim().toLowerCase()}</Text>.
            </Text>
            <Field
              label="Code"
              value={code}
              onChangeText={(value) => setCode(value.replace(/\D/g, '').slice(0, 6))}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="sms-otp"
              maxLength={6}
              code
              onSubmitEditing={() => void submitCode()}
            />
            <ErrorLine message={error} />
            <View style={styles.linkRow}>
              {resendIn > 0 ? (
                <Text style={styles.muted}>Resend code in {resendIn}s</Text>
              ) : (
                <TouchableOpacity onPress={() => void sendCode()} disabled={busy} accessibilityRole="button">
                  <Text style={styles.link}>Resend code</Text>
                </TouchableOpacity>
              )}
            </View>
            <Primary label="Verify" busy={busy} disabled={code.length !== 6} onPress={() => void submitCode()} />
          </>
        ) : null}

        {step === 'su-name' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              What's your name?
            </Text>
            <Text style={styles.helper}>This appears on mail you send.</Text>
            <Field
              label="First name"
              value={firstName}
              onChangeText={setFirstName}
              autoCapitalize="words"
              textContentType="givenName"
              autoComplete="name-given"
            />
            <Field
              label="Last name (optional)"
              value={lastName}
              onChangeText={setLastName}
              autoCapitalize="words"
              textContentType="familyName"
              autoComplete="name-family"
              autoFocus={false}
              onSubmitEditing={submitName}
            />
            <ErrorLine message={error} />
            <Primary label="Next" onPress={submitName} />
          </>
        ) : null}

        {step === 'su-password' ? (
          <>
            <Text style={styles.h1} accessibilityRole="header">
              Create a password
            </Text>
            <Text style={styles.helper}>Enter the password you would like to use with your account.</Text>
            <Field
              label="Create password"
              value={password}
              onChangeText={setPassword}
              secureTextEntry={!showPassword}
              textContentType="newPassword"
              autoComplete="password-new"
              trailing={reveal}
              onSubmitEditing={() => void submitPassword()}
            />
            <Text style={styles.small}>At least {MIN_PASSWORD_LENGTH} characters.</Text>
            <ErrorLine message={error} />
            <Primary label="Create account" busy={busy} onPress={() => void submitPassword()} />
          </>
        ) : null}

        {step === 'su-done' ? (
          <>
            <View style={styles.doneMark}>
              <Check size={28} color={colors.success} />
            </View>
            <Text style={styles.h1} accessibilityRole="header">
              You're all set
            </Text>
            <Text style={styles.helper}>
              {firstName.trim() ? `${firstName.trim()}, your` : 'Your'} new address is ready. A welcome email is waiting in
              your inbox.
            </Text>
            <ErrorLine message={error} />
            <Primary label="Open inbox" busy={busy} onPress={() => void openInbox()} />
          </>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

interface FieldProps {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  secureTextEntry?: boolean;
  keyboardType?: string;
  textContentType?: string;
  autoComplete?: string;
  autoCapitalize?: 'none' | 'words';
  autoFocus?: boolean;
  maxLength?: number;
  suffix?: string;
  trailing?: React.ReactNode;
  code?: boolean;
  onSubmitEditing?: () => void;
}

function Field({ label, suffix, trailing, code, autoCapitalize = 'none', autoFocus = true, ...input }: FieldProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [focused, setFocused] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={[styles.fieldLabel, focused && styles.fieldLabelFocused]}>{label}</Text>
      <View style={[styles.fieldBox, focused && styles.fieldBoxFocused]}>
        <TextInput
          {...input}
          accessibilityLabel={label}
          autoCapitalize={autoCapitalize}
          autoCorrect={false}
          spellCheck={false}
          autoFocus={autoFocus}
          returnKeyType="next"
          placeholderTextColor={colors.muted}
          selectionColor={colors.accent}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          style={[styles.input, code && styles.codeInput]}
        />
        {suffix ? <Text style={styles.suffix}>{suffix}</Text> : null}
        {trailing}
      </View>
    </View>
  );
}

function ErrorLine({ message }: { message: string | null }) {
  const styles = useStyles();
  if (!message) return null;
  return (
    <Text style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="polite">
      {message}
    </Text>
  );
}

function LinkRow({ prefix, label, onPress }: { prefix: string; label: string; onPress: () => void }) {
  const styles = useStyles();
  return (
    <View style={styles.linkRow}>
      <Text style={styles.muted}>{prefix} </Text>
      <TouchableOpacity onPress={onPress} accessibilityRole="button">
        <Text style={styles.link}>{label}</Text>
      </TouchableOpacity>
    </View>
  );
}

function Primary({
  label,
  onPress,
  busy = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const off = busy || disabled;
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityState={{ disabled: off, busy }}
      activeOpacity={0.8}
      style={[styles.primary, off && styles.primaryOff]}
    >
      {busy ? <ActivityIndicator size="small" color={colors.headerText} /> : null}
      <Text style={styles.primaryText}>{label}</Text>
    </TouchableOpacity>
  );
}

function Secondary({
  label,
  onPress,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const styles = useStyles();
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      activeOpacity={0.7}
      style={[styles.secondary, disabled && styles.primaryOff]}
    >
      <Text style={styles.secondaryText}>{label}</Text>
    </TouchableOpacity>
  );
}

const IOS = Platform.OS === 'ios';
const buttonRadius = Platform.select({ ios: radii.md, android: radii.full, default: radii.md });

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  topbar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.sm,
  },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  hidden: { opacity: 0 },
  body: {
    flexGrow: 1,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.base,
    width: '100%',
    maxWidth: 480,
    alignSelf: 'center',
  },
  brand: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.xl },
  logo: {
    width: 28,
    height: 28,
    borderRadius: radii.md,
    backgroundColor: c.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wordmark: { color: c.text, fontSize: typography.fontSizes.md, fontWeight: typography.fontWeights.semibold },
  chip: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.full,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.base,
  },
  chipText: { color: c.text, fontSize: typography.fontSizes.sm },
  help: {
    backgroundColor: c.surface,
    borderRadius: radii.lg,
    padding: spacing.base,
    marginBottom: spacing.base,
  },
  helpText: { color: c.textSecondary, fontSize: typography.fontSizes.sm, lineHeight: 19 },
  h1: {
    color: c.text,
    fontSize: IOS ? typography.fontSizes.xxl : typography.fontSizes.xl,
    fontWeight: IOS ? typography.fontWeights.bold : typography.fontWeights.regular,
    marginBottom: spacing.sm,
  },
  helper: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.base,
    lineHeight: 21,
    marginBottom: spacing.lg,
  },
  strong: { color: c.text, fontWeight: typography.fontWeights.semibold },
  stack: { gap: spacing.md, marginTop: spacing.xl },
  ctaHint: {
    color: c.muted,
    fontSize: typography.fontSizes.xs,
    textAlign: 'center',
    marginTop: -spacing.xs,
  },
  field: { marginBottom: spacing.base },
  fieldLabel: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
    marginBottom: spacing.xs,
  },
  fieldLabelFocused: { color: c.accent },
  fieldBox: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingHorizontal: spacing.md,
    borderRadius: IOS ? radii.lg : radii.sm,
    backgroundColor: IOS ? c.surface : 'transparent',
    borderWidth: IOS ? 1 : 1.5,
    borderColor: IOS ? c.surface : c.border,
  },
  fieldBoxFocused: { borderColor: c.accent, borderWidth: 2 },
  input: {
    flex: 1,
    color: c.text,
    fontSize: typography.fontSizes.md,
    paddingVertical: spacing.md,
  },
  codeInput: { letterSpacing: 8, fontSize: typography.fontSizes.lg },
  suffix: { color: c.textSecondary, fontSize: typography.fontSizes.md, marginLeft: spacing.xs },
  trailing: { paddingLeft: spacing.sm },
  error: { color: c.danger, fontSize: typography.fontSizes.sm, lineHeight: 19, marginBottom: spacing.md },
  linkRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', marginBottom: spacing.lg },
  forgotRow: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: -spacing.sm, marginBottom: spacing.base },
  link: { color: c.accent, fontSize: typography.fontSizes.base, fontWeight: typography.fontWeights.medium },
  muted: { color: c.muted, fontSize: typography.fontSizes.base },
  small: { color: c.muted, fontSize: typography.fontSizes.sm, marginTop: -spacing.sm, marginBottom: spacing.base },
  primary: {
    flexDirection: 'row',
    gap: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 50,
    borderRadius: buttonRadius,
    backgroundColor: c.accent,
    marginTop: spacing.sm,
  },
  primaryOff: { opacity: 0.5 },
  primaryText: {
    // White on the accent fill in both themes (dark textInverse is black).
    color: c.headerText,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
  },
  secondary: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 50,
    borderRadius: buttonRadius,
    borderWidth: 1,
    borderColor: c.border,
  },
  secondaryText: { color: c.text, fontSize: typography.fontSizes.md, fontWeight: typography.fontWeights.semibold },
  doneMark: {
    width: 56,
    height: 56,
    borderRadius: radii.full,
    backgroundColor: c.successSubtle,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.lg,
  },
}));
