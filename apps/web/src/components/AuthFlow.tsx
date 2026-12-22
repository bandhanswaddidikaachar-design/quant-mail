'use client';

/**
 * QuantMail sign-in and account creation (DESIGN.md section 3).
 * One question per page. A session exists only after the server returns a
 * real token from /v1/auth/login or /v1/auth/signup/complete; this screen
 * cannot be dismissed without one.
 */
import React, { useContext, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronLeft, CircleHelp, Eye, EyeOff, KeyRound, Loader2, Pencil, ShieldCheck } from 'lucide-react';
import { QuantMailLogo } from './shell/icons';
import { ApiError, type AuthSession } from '@/lib/api';
import {
  checkHandle,
  completeSignup,
  errorMessage,
  isValidEmail,
  isValidHandle,
  login,
  MIN_PASSWORD_LENGTH,
  normalizeHandle,
  QUANT_DOMAIN,
  startSignup,
  verifySignup,
} from '@/lib/api-settings';
import { forgotPassword, rateLimitMessage, resetPassword, signInWithPasskey } from '@/lib/api-security';
import { isConditionalMediationAvailable, isPasskeyCancelled, isPasskeySupported } from '@/lib/webauthn';
import { QUANTOS_ECOSYSTEM } from '@/lib/app-shell';
import { createScrollChromeState, stepScrollChrome } from '@/lib/scroll-chrome';
import {
  identityLabel,
  isUsableIdentifier,
  previousStep,
  recoveryExit,
  recoveryRequest,
  type AuthStep as Step,
  type RecoveryOrigin,
} from '@/lib/auth-navigation';


const HELP: Record<Step, string> = {
  welcome: 'Create a free @quantmail.in address, or sign in if you already have one.',
  'signin-id': 'Enter your QuantMail address (name@quantmail.in), your username, or the email you signed up with.',
  'signin-password': 'Passwords are case sensitive. You can reset your password or sign in with a passkey.',
  'signin-totp': 'Enter the 6-digit code from your authenticator app, or one of your saved recovery codes.',
  'forgot-id': 'Enter your QuantMail address, username or recovery email. We will send a code if an account exists.',
  'reset-password': 'The code expires after 15 minutes. Choose a password you do not use anywhere else.',
  'su-handle': 'Your address can use 3 to 30 lowercase letters, numbers, dots, dashes or underscores. It must start and end with a letter or number.',
  'su-email': 'We send a one-time code to this email to confirm you are a real person. It becomes your recovery email.',
  'su-code': 'The code expires after 15 minutes. Check your spam folder, or go back and use a different email.',
  'su-name': 'This name appears as the sender name on mail you send.',
  'su-password': `Use at least ${MIN_PASSWORD_LENGTH} characters. Mixing letters, numbers and symbols makes it harder to guess.`,
  'su-done': 'Your mailbox is ready. You can add other mail accounts later from the account menu.',
};

const RESEND_SECONDS = 30;

/** A message meant to be shown as-is, bypassing the generic status-code mapping. */
class FlowError extends Error {}

export interface AuthFlowProps {
  onAuthenticated: (session: AuthSession) => void;
  /** Shown once on the sign-in page, for example after a session expired. */
  notice?: string | null;
}

export default function AuthFlow({ onAuthenticated, notice }: AuthFlowProps) {
  const [step, setStep] = useState<Step>(notice ? 'signin-id' : 'welcome');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [identifier, setIdentifier] = useState('');
  /** The recovery request is tied to the address it was sent for, not to what the field says now. */
  const [recoveryIdentifier, setRecoveryIdentifier] = useState('');
  const [requestedIdentifier, setRequestedIdentifier] = useState('');
  const [recoveryOrigin, setRecoveryOrigin] = useState<RecoveryOrigin>('direct');
  const busyRef = useRef(false);
  const [loginPassword, setLoginPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [resetCode, setResetCode] = useState('');
  /** Identifies the reset request; earlier codes remain valid until their own expiry or a successful reset. */
  const [resetRequestId, setResetRequestId] = useState('');
  const [replacementPassword, setReplacementPassword] = useState('');
  const [confirmReplacementPassword, setConfirmReplacementPassword] = useState('');
  const [passkeySupported, setPasskeySupported] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const conditionalPasskeyRef = useRef<AbortController | null>(null);
  const modalPasskeyRef = useRef(false);
  const onAuthenticatedRef = useRef(onAuthenticated);
  onAuthenticatedRef.current = onAuthenticated;

  const [handle, setHandle] = useState('');
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [code, setCode] = useState('');
  const [verificationToken, setVerificationToken] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [resendIn, setResendIn] = useState(0);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [topbarHidden, setTopbarHidden] = useState(false);
  const [pageScrolled, setPageScrolled] = useState(false);
  const scrollChromeRef = useRef(createScrollChromeState());

  const finishAuthentication = (result: AuthSession) => {
    setLoginPassword('');
    if (!window.location.hash) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#mail`);
    onAuthenticatedRef.current(result);
  };

  useEffect(() => {
    setPasskeySupported(isPasskeySupported());
  }, []);

  useEffect(() => {
    const auth = new URLSearchParams(window.location.search).get('auth');
    if (auth === 'forgot') setStep('forgot-id');
    else if (auth === 'signin') setStep('signin-id');
    else if (auth === 'signup') setStep('su-handle');
  }, []);

  useEffect(() => {
    if (step !== 'signin-id' || !passkeySupported) return;
    let active = true;

    const startConditionalPasskey = async () => {
      if (!(await isConditionalMediationAvailable()) || !active || modalPasskeyRef.current) return;
      const controller = new AbortController();
      conditionalPasskeyRef.current = controller;
      try {
        const result = await signInWithPasskey({ conditional: true, signal: controller.signal });
        if (active && !controller.signal.aborted && result) finishAuthentication(result);
      } catch {
        // Autofill stays quiet when no credential is available or the request is interrupted.
      } finally {
        if (conditionalPasskeyRef.current === controller) conditionalPasskeyRef.current = null;
      }
    };

    void startConditionalPasskey();
    return () => {
      active = false;
      conditionalPasskeyRef.current?.abort();
      conditionalPasskeyRef.current = null;
    };
  }, [passkeySupported, step]);

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = window.setTimeout(() => setResendIn((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [resendIn]);

  const go = (next: Step) => {
    setError(null);
    setShowPassword(false);
    // A password or code never outlives the account it was typed for.
    if (next === 'welcome' || next === 'signin-id' || next === 'forgot-id') {
      setLoginPassword('');
      setTotpCode('');
    }
    if (next === 'signin-password') setTotpCode('');
    setStep(next);
  };

  const recoveryContext = { origin: recoveryOrigin, signinIdentifier: identifier, recoveryIdentifier };

  const clearResetState = () => {
    setResetCode('');
    setResetRequestId('');
    setRequestedIdentifier('');
    setReplacementPassword('');
    setConfirmReplacementPassword('');
  };

  const startRecovery = (origin: RecoveryOrigin) => {
    if (busyRef.current) return;
    setRecoveryOrigin(origin);
    setRecoveryIdentifier(identifier.trim());
    clearResetState();
    go('forgot-id');
  };

  /** Leaves recovery. `toAddress` forces the address step instead of the step recovery was opened from. */
  const leaveRecovery = (toAddress: boolean) => {
    if (busyRef.current) return;
    const exit = recoveryExit(recoveryContext);
    clearResetState();
    setIdentifier(exit.identifier);
    go(toAddress ? 'signin-id' : exit.step);
  };

  const back = () => {
    if (busy || busyRef.current || modalPasskeyRef.current) return;
    if (step === 'forgot-id') {
      leaveRecovery(false);
      return;
    }
    if (step === 'reset-password') clearResetState();
    const previous = previousStep(step, recoveryContext);
    if (previous) go(previous);
  };

  const changeAccount = () => {
    if (busy || busyRef.current || modalPasskeyRef.current) return;
    go('signin-id');
  };

  const run = async (task: () => Promise<void>) => {
    // The ref closes the gap between a tap and the next render, so a double tap or Enter cannot submit twice.
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      // FlowError text is written for this page; server errors go through the shared mapper.
      setError(err instanceof FlowError ? err.message : (rateLimitMessage(err) ?? errorMessage(err)));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const cleanHandle = normalizeHandle(handle);
  const newAddress = `${cleanHandle}@${QUANT_DOMAIN}`;
  /** True while a request or the passkey prompt runs: navigation and inputs hold still until it settles. */
  const pending = busy || passkeyBusy;
  const signinChip = identityLabel(identifier);
  const recoveryChip = identityLabel(requestedIdentifier);

  const submitSigninId = () => {
    if (busyRef.current) return;
    if (!isUsableIdentifier(identifier)) {
      setError('Enter your QuantMail address, username or email.');
      return;
    }
    go('signin-password');
  };

  const submitSigninPassword = () =>
    run(async () => {
      if (!loginPassword) throw new FlowError('Enter your password.');
      try {
        const result = await login(identifier.trim().toLowerCase(), loginPassword);
        finishAuthentication(result);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'TOTP_REQUIRED') {
          setError(null);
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
      const trimmed = totpCode.trim();
      if (!trimmed) throw new FlowError('Enter your authenticator or recovery code.');
      try {
        const result = await login(identifier.trim().toLowerCase(), loginPassword, trimmed);
        setTotpCode('');
        finishAuthentication(result);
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

  const sendRecoveryCode = () =>
    run(async () => {
      const id = (step === 'reset-password' ? requestedIdentifier : recoveryIdentifier).trim();
      if (!isUsableIdentifier(id)) throw new FlowError('Enter your QuantMail address, username or email.');
      const { resetId } = await forgotPassword(id);
      const request = recoveryRequest(id, resetId);
      if (!request) throw new FlowError('We could not start recovery. Try again in a moment.');
      setResetRequestId(request.resetId);
      setRequestedIdentifier(request.identifier);
      setResetCode('');
      setResendIn(RESEND_SECONDS);
      if (step !== 'reset-password') {
        setReplacementPassword('');
        setConfirmReplacementPassword('');
        go('reset-password');
      }
    });

  const submitPasswordReset = () =>
    run(async () => {
      const request = recoveryRequest(requestedIdentifier, resetRequestId);
      if (!request) throw new FlowError('Request a new code to continue.');
      if (resetCode.length !== 6) throw new FlowError('Enter the 6-digit code.');
      if (replacementPassword.length < MIN_PASSWORD_LENGTH) {
        throw new FlowError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
      }
      if (replacementPassword !== confirmReplacementPassword) throw new FlowError('The new passwords don’t match.');
      try {
        const result = await resetPassword({
          identifier: request.identifier,
          resetId: request.resetId,
          code: resetCode,
          newPassword: replacementPassword,
        });
        clearResetState();
        finishAuthentication(result);
      } catch (err) {
        const limited = rateLimitMessage(err);
        if (limited) throw new FlowError(limited);
        if (err instanceof ApiError && err.code === 'INVALID_CODE') {
          throw new FlowError('That code is wrong or has expired.');
        }
        if (err instanceof ApiError && err.code === 'WEAK_PASSWORD') {
          throw new FlowError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
        }
        throw err;
      }
    });

  const submitModalPasskey = async () => {
    if (passkeyBusy || busyRef.current) return;
    busyRef.current = true;
    modalPasskeyRef.current = true;
    conditionalPasskeyRef.current?.abort();
    conditionalPasskeyRef.current = null;
    setPasskeyBusy(true);
    setError(null);
    try {
      const result = await signInWithPasskey();
      if (result) finishAuthentication(result);
    } catch (err) {
      if (!isPasskeyCancelled(err)) {
        setError("This browser couldn't verify a passkey. Sign in with your password instead, or add a passkey later in Settings.");
      }
    } finally {
      modalPasskeyRef.current = false;
      busyRef.current = false;
      setPasskeyBusy(false);
    }
  };

  const submitHandle = () =>
    run(async () => {
      if (!isValidHandle(cleanHandle)) {
        throw new FlowError(HELP['su-handle']);
      }
      const result = await checkHandle(cleanHandle);
      if (!result.available) {
        throw new FlowError(
          result.suggestion
            ? `${newAddress} is taken. Try ${result.suggestion}@${QUANT_DOMAIN}.`
            : `${newAddress} is taken. Try another address.`);
      }
      go('su-email');
    });

  const sendCode = () =>
    run(async () => {
      const email = recoveryEmail.trim().toLowerCase();
      if (!isValidEmail(email)) throw new FlowError('Enter a valid email address.');
      if (email.endsWith(`@${QUANT_DOMAIN}`)) {
        throw new FlowError('Use an email you can already read, such as your Gmail address.');
      }
      try {
        await startSignup(email);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'USER_EXISTS') {
          throw new FlowError('An account already uses that recovery email. Sign in instead, or use a different email.');
        }
        throw err;
      }
      setCode('');
      setResendIn(RESEND_SECONDS);
      if (step !== 'su-code') go('su-code');
    });

  const submitCode = () =>
    run(async () => {
      const token = await verifySignup(recoveryEmail, code);
      setVerificationToken(token);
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
        const result = await completeSignup({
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

  const chipEditable = step === 'signin-password' || step === 'signin-totp';
  const chip =
    step === 'signin-password' || step === 'signin-totp'
      ? signinChip
      : step === 'reset-password'
        ? recoveryChip
        : step === 'su-email' || step === 'su-code' || step === 'su-name' || step === 'su-password' || step === 'su-done'
          ? newAddress
          : null;

  const onSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    switch (step) {
      case 'signin-id':
        submitSigninId();
        break;
      case 'signin-password':
        void submitSigninPassword();
        break;
      case 'signin-totp':
        void submitSigninTotp();
        break;
      case 'forgot-id':
        void sendRecoveryCode();
        break;
      case 'reset-password':
        void submitPasswordReset();
        break;
      case 'su-handle':
        void submitHandle();
        break;
      case 'su-email':
        void sendCode();
        break;
      case 'su-code':
        void submitCode();
        break;
      case 'su-name':
        submitName();
        break;
      case 'su-password':
        void submitPassword();
        break;
      case 'su-done':
        if (session) {
          if (!window.location.hash) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#mail`);
          onAuthenticated(session);
        }
        break;
      default:
        break;
    }
  };

  useEffect(() => {
    if (step !== 'welcome') {
      scrollChromeRef.current = createScrollChromeState();
      setTopbarHidden(false);
    }
  }, [step]);

  const handlePageScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const scrollTop = event.currentTarget.scrollTop;
    const scrolledNow = scrollTop > 8;
    if (scrolledNow !== pageScrolled) setPageScrolled(scrolledNow);
    const next = stepScrollChrome(scrollChromeRef.current, scrollTop, {
      lockedVisible: step !== 'welcome',
      topThreshold: 36,
      hideDelta: 14,
      showDelta: 10,
    });
    const prevHidden = scrollChromeRef.current.hidden;
    scrollChromeRef.current = next;
    if (next.hidden !== prevHidden) setTopbarHidden(next.hidden);
  };

  const canGoBack = step === 'forgot-id' || previousStep(step, recoveryContext) !== undefined;

  return (
    <div
      className="auth-page"
      data-scrolled={pageScrolled ? 'true' : undefined}
      data-topbar-hidden={topbarHidden && step === 'welcome' ? 'true' : undefined}
      onScroll={handlePageScroll}
    >
      <header className="auth-topbar">
        <button
          type="button"
          className="auth-icon-btn"
          onClick={back}
          disabled={pending}
          aria-label="Back"
          style={{ visibility: canGoBack ? 'visible' : 'hidden' }}
        >
          <ChevronLeft size={22} aria-hidden />
        </button>
        <a
          className="auth-icon-btn"
          href="mailto:support@quantmail.in?subject=QuantMail%20help"
          aria-label="Email QuantMail support"
          title="Email support@quantmail.in"
        >
          <CircleHelp size={20} aria-hidden />
        </a>
      </header>

      <div className={`auth-hero${step === 'welcome' ? ' auth-hero--welcome' : ''}`}>
        {step === 'welcome' ? <LandingPreview /> : null}
        <main className="auth-card">
          <div className="auth-brand">
            <QuantMailLogo size={30} className="auth-logo-mark" />
            <span className="auth-wordmark">QuantMail</span>
          </div>

          {chip && chipEditable ? (
            <button
              type="button"
              className="auth-chip auth-chip--button"
              onClick={changeAccount}
              disabled={pending}
              aria-label={`Change account. Signing in as ${chip}`}
            >
              <span className="auth-chip-text">{chip}</span>
              <span className="auth-chip-change" aria-hidden>
                <Pencil size={13} aria-hidden />
                Change
              </span>
            </button>
          ) : chip ? (
            <div className="auth-chip">
              <span className="auth-chip-text">{chip}</span>
            </div>
          ) : null}

          <PendingContext.Provider value={pending}>
          <form className="auth-form" onSubmit={onSubmit} noValidate>
            {step === 'welcome' ? (
              <>
                <div className="auth-sso-pill">
                  <ShieldCheck size={14} aria-hidden />
                  <span>
                    QuantID SSO · <strong>id.quantmail.in</strong>
                  </span>
                </div>
                <h1 className="auth-h1">Welcome to QuantMail</h1>
                <p className="auth-helper">Private, fast email with your own @{QUANT_DOMAIN} address.</p>
                <div className="auth-actions-stack">
                  <button type="button" className="auth-primary" onClick={() => go('su-handle')} disabled={pending}>
                    Create your @{QUANT_DOMAIN} address
                  </button>
                  <button type="button" className="auth-secondary" onClick={() => go('signin-id')} disabled={pending}>
                    Sign in
                  </button>
                </div>
                <p className="auth-ecosystem-hint">
                  One QuantID for Mail, Calendar, Quanty, QuantGit, QuantZing &amp; QuantCooks
                </p>
                {passkeySupported ? (
                  <PasskeyOption busy={busy || passkeyBusy} active={passkeyBusy} onClick={() => void submitModalPasskey()} />
                ) : null}
              </>
            ) : null}

          {step === 'signin-id' ? (
            <>
              <div className="auth-sso-pill">
                <ShieldCheck size={14} aria-hidden />
                <span>
                  QuantID SSO · <strong>id.quantmail.in</strong>
                </span>
              </div>
              <h1 className="auth-h1">Sign in</h1>
              {notice ? <p className="auth-notice">{notice}</p> : null}
              <Field
                label="Email or username"
                value={identifier}
                onChange={setIdentifier}
                autoComplete="username webauthn"
                inputMode="email"
                autoFocus
              />
              <ErrorLine message={error} />
              <p className="auth-link-row">
                <button type="button" className="auth-link" onClick={() => startRecovery('identifier')} disabled={pending}>
                  Forgot password?
                </button>
              </p>
              <p className="auth-link-row">
                New to QuantMail?{' '}
                <button type="button" className="auth-link" onClick={() => go('su-handle')} disabled={pending}>
                  Create an account
                </button>
              </p>
              <Primary busy={busy} disabled={passkeyBusy}>
                Next
              </Primary>
              {passkeySupported ? (
                <PasskeyOption busy={busy || passkeyBusy} active={passkeyBusy} onClick={() => void submitModalPasskey()} />
              ) : null}
            </>
          ) : null}

          {step === 'signin-password' ? (
            <>
              <div className="auth-sso-pill">
                <ShieldCheck size={14} aria-hidden />
                <span>
                  QuantID SSO · <strong>id.quantmail.in</strong>
                </span>
              </div>
              <h1 className="auth-h1">Enter password</h1>
              {/* type="text" + hidden, placed before the password: Chrome only pairs a preceding username field. */}
              <input type="text" name="username" value={signinChip} autoComplete="username" readOnly hidden aria-hidden tabIndex={-1} />
              <Field
                label="Password"
                value={loginPassword}
                onChange={setLoginPassword}
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                autoFocus
                trailing={<RevealButton shown={showPassword} onToggle={() => setShowPassword((v) => !v)} />}
              />
              <p className="auth-link-row">
                <button type="button" className="auth-link" onClick={() => startRecovery('password')} disabled={pending}>
                  Forgot password?
                </button>
              </p>
              <ErrorLine message={error} />
              <Primary busy={busy} disabled={passkeyBusy}>
                Sign in
              </Primary>
              {passkeySupported ? (
                <PasskeyOption busy={busy || passkeyBusy} active={passkeyBusy} onClick={() => void submitModalPasskey()} />
              ) : null}
            </>
          ) : null}

          {step === 'signin-totp' ? (
            <>
              <div className="auth-sso-pill">
                <ShieldCheck size={14} aria-hidden />
                <span>Two-factor verification</span>
              </div>
              <h1 className="auth-h1">Enter your code</h1>
              <p className="auth-helper">
                Enter the 6-digit code from your authenticator app, or one of your saved recovery codes.
              </p>
              <Field
                label="Authenticator or recovery code"
                value={totpCode}
                onChange={setTotpCode}
                inputMode="text"
                autoComplete="one-time-code"
                autoFocus
                className="auth-code"
              />
              <ErrorLine message={error} />
              <Primary busy={busy} disabled={!totpCode.trim()}>
                Verify &amp; sign in
              </Primary>
            </>
          ) : null}

          {step === 'forgot-id' ? (
            <>
              <h1 className="auth-h1">Forgot password?</h1>
              <p className="auth-helper">Enter your QuantMail address, username or recovery email.</p>
              <Field
                label="Email or username"
                value={recoveryIdentifier}
                onChange={setRecoveryIdentifier}
                autoComplete="username"
                inputMode="email"
                autoFocus
              />
              <ErrorLine message={error} />
              <p className="auth-link-row">
                <button type="button" className="auth-link" onClick={() => leaveRecovery(true)} disabled={pending}>
                  Back to sign in
                </button>
              </p>
              <Primary busy={busy}>Send code</Primary>
            </>
          ) : null}

          {step === 'reset-password' ? (
            <>
              <h1 className="auth-h1">Reset password</h1>
              <p className="auth-helper">
                If an account matches, we sent a 6-digit code to its recovery email. It expires in 15 minutes. After you
                resend, use the code in the newest email.
              </p>
              <input type="text" name="username" value={recoveryChip} autoComplete="username" readOnly hidden aria-hidden tabIndex={-1} />
              <Field
                label="6-digit code"
                value={resetCode}
                onChange={(value) => setResetCode(value.replace(/\D/g, '').slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                autoFocus
                className="auth-code"
              />
              <Field
                label="New password"
                value={replacementPassword}
                onChange={setReplacementPassword}
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                trailing={<RevealButton shown={showPassword} onToggle={() => setShowPassword((v) => !v)} />}
              />
              <Field
                label="Confirm new password"
                value={confirmReplacementPassword}
                onChange={setConfirmReplacementPassword}
                type="password"
                autoComplete="new-password"
              />
              <p className="auth-muted auth-small">At least {MIN_PASSWORD_LENGTH} characters.</p>
              <ErrorLine message={error} />
              <p className="auth-link-row">
                {resendIn > 0 ? (
                  <span className="auth-muted">Resend code in {resendIn}s</span>
                ) : (
                  <button type="button" className="auth-link" onClick={() => void sendRecoveryCode()} disabled={pending}>
                    Resend code
                  </button>
                )}{' '}
                <button type="button" className="auth-link" onClick={() => leaveRecovery(true)} disabled={pending}>
                  Back to sign in
                </button>
              </p>
              <Primary busy={busy} disabled={resetCode.length !== 6 || !replacementPassword || !confirmReplacementPassword}>
                Reset password
              </Primary>
            </>
          ) : null}

          {step === 'su-handle' ? (
            <>
              <h1 className="auth-h1">Create your address</h1>
              <p className="auth-helper">This is the email address people will use to reach you.</p>
              <Field
                label="New email"
                value={handle}
                onChange={(value) => setHandle(value.replace(/\s/g, '').toLowerCase())}
                autoComplete="off"
                autoFocus
                suffix={`@${QUANT_DOMAIN}`}
                required
                minLength={3}
                maxLength={30}
                pattern="[a-z0-9._-]+"
              />
              <p className="auth-muted auth-small">{HELP['su-handle']}</p>
              <ErrorLine message={error} />
              <LegalNote consent />
              <p className="auth-link-row">
                Already have an account?{' '}
                <button type="button" className="auth-link" onClick={() => go('signin-id')} disabled={pending}>
                  Sign in
                </button>
              </p>
              <Primary busy={busy}>Next</Primary>
            </>
          ) : null}

          {step === 'su-email' ? (
            <>
              <h1 className="auth-h1">Add a recovery email</h1>
              <p className="auth-helper">We&apos;ll send a code to this email to confirm it&apos;s you.</p>
              <Field
                label="Recovery email"
                value={recoveryEmail}
                onChange={setRecoveryEmail}
                type="email"
                autoComplete="email"
                inputMode="email"
                autoFocus
              />
              <ErrorLine message={error} />
              <Primary busy={busy}>Send code</Primary>
            </>
          ) : null}

          {step === 'su-code' ? (
            <>
              <h1 className="auth-h1">Enter code</h1>
              <p className="auth-helper">
                We sent a 6-digit code to <strong>{recoveryEmail.trim().toLowerCase()}</strong>.
              </p>
              <Field
                label="Code"
                value={code}
                onChange={(value) => setCode(value.replace(/\D/g, '').slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                className="auth-code"
              />
              <ErrorLine message={error} />
              <p className="auth-link-row">
                {resendIn > 0 ? (
                  <span className="auth-muted">Resend code in {resendIn}s</span>
                ) : (
                  <button type="button" className="auth-link" onClick={() => void sendCode()} disabled={busy}>
                    Resend code
                  </button>
                )}
              </p>
              <Primary busy={busy} disabled={code.length !== 6}>
                Verify
              </Primary>
            </>
          ) : null}

          {step === 'su-name' ? (
            <>
              <h1 className="auth-h1">What&apos;s your name?</h1>
              <p className="auth-helper">This appears on mail you send.</p>
              <Field label="First name" value={firstName} onChange={setFirstName} autoComplete="given-name" autoFocus />
              <Field label="Last name (optional)" value={lastName} onChange={setLastName} autoComplete="family-name" />
              <ErrorLine message={error} />
              <Primary busy={busy}>Next</Primary>
            </>
          ) : null}

          {step === 'su-password' ? (
            <>
              <h1 className="auth-h1">Create a password</h1>
              <p className="auth-helper">Enter the password you would like to use with your account.</p>
              <input type="text" name="username" value={newAddress} autoComplete="username" readOnly hidden aria-hidden tabIndex={-1} />
              <Field
                label="Create password"
                value={password}
                onChange={setPassword}
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                autoFocus
                trailing={<RevealButton shown={showPassword} onToggle={() => setShowPassword((v) => !v)} />}
              />
              <p className="auth-muted auth-small">At least {MIN_PASSWORD_LENGTH} characters.</p>
              <ErrorLine message={error} />
              <LegalNote consent />
              <Primary busy={busy}>Create account</Primary>
            </>
          ) : null}

          {step === 'su-done' ? (
            <>
              <div className="auth-done-mark" aria-hidden>
                <Check size={28} />
              </div>
              <h1 className="auth-h1">You&apos;re all set</h1>
              <p className="auth-helper">
                {firstName.trim() ? `${firstName.trim()}, your` : 'Your'} new address is ready. A welcome email is waiting in your
                inbox.
              </p>
              <Primary busy={false}>Open inbox</Primary>
            </>
          ) : null}
        </form>
          </PendingContext.Provider>
      </main>
      </div>

      <footer className="auth-footer">
        <nav className="auth-legal-nav" aria-label="Help, legal and Quant ecosystem">
          <div className="auth-nav-group auth-nav-legal">
            <a href="mailto:support@quantmail.in?subject=QuantMail%20feedback" className="auth-footer-link">
              Help and feedback
            </a>
            <a href="/terms" className="auth-footer-link">
              Terms
            </a>
            <a href="/privacy" className="auth-footer-link">
              Privacy
            </a>
          </div>
          <span className="auth-footer-sep" aria-hidden />
          <div className="auth-nav-group auth-nav-eco">
            {QUANTOS_ECOSYSTEM.map((item) => (
              <a key={item.id} href={item.href} className="auth-footer-link">
                {item.id === 'quanty' ? 'Quanty' : item.label}
              </a>
            ))}
          </div>
        </nav>
      </footer>
    </div>
  );
}

const PREVIEW_MAIL = [
  {
    id: 'quantid',
    initials: 'Q',
    tone: 'brand',
    from: 'QuantID',
    subject: 'Your weekly security digest',
    snippet: 'No new sign-ins on your account this week. Review active sessions anytime.',
    time: '09:41',
  },
  {
    id: 'quantcooks',
    initials: 'QC',
    tone: 'mox',
    from: 'QuantCooks',
    subject: 'Launch trailer v3 rendered',
    snippet: '4K timeline export finished with synced captions and studio voiceover.',
    time: '08:15',
  },
  {
    id: 'quantgit',
    initials: 'QG',
    tone: 'ok',
    from: 'QuantGit',
    subject: 'Pull request #42 merged',
    snippet: 'quant-mail: landing refresh is live on main. Nice work!',
    time: 'Tue',
  },
  {
    id: 'quantzing',
    initials: 'M',
    tone: 'plain',
    from: 'Maya on QuantZing',
    subject: 'Mentioned you in a post',
    snippet: 'Loved the photos from the coast walk — sharing with the group.',
    time: 'Mon',
  },
] as const;

const PREVIEW_POINTS = [
  'Private, fast email with your own @quantmail.in address',
  'One QuantID account for Mail, Calendar, Quanty, QuantGit, QuantZing & QuantCooks',
  'Passkey-ready — sign in without a password',
  'Protected by QuantID single sign-on (PKCE)',
] as const;

function LandingPreview() {
  return (
    <aside className="auth-preview">
      <div className="auth-preview-window" aria-hidden="true">
        <div className="auth-preview-bar">
          <span className="auth-preview-dots">
            <i />
            <i />
            <i />
          </span>
          <span className="auth-preview-addr">you@quantmail.in</span>
          <span className="auth-preview-compose">
            <Pencil size={12} />
            Compose
          </span>
        </div>
        <div className="auth-preview-rows">
          {PREVIEW_MAIL.map((mail) => (
            <div key={mail.id} className="auth-preview-row">
              <span className={`auth-preview-avatar auth-preview-avatar--${mail.tone}`}>{mail.initials}</span>
              <span className="auth-preview-body">
                <span className="auth-preview-from">{mail.from}</span>
                <span className="auth-preview-subject">{mail.subject}</span>
                <span className="auth-preview-snippet">{mail.snippet}</span>
              </span>
              <span className="auth-preview-time">{mail.time}</span>
            </div>
          ))}
        </div>
      </div>
      <ul className="auth-preview-points" aria-label="Why QuantMail">
        {PREVIEW_POINTS.map((point) => (
          <li key={point}>
            <Check size={15} aria-hidden />
            <span>{point}</span>
          </li>
        ))}
      </ul>
    </aside>
  );
}

/** While a request or passkey prompt is pending, inputs become read-only (they keep focus) and the reveal toggle holds still. */
const PendingContext = React.createContext(false);

interface FieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode'];
  maxLength?: number;
  minLength?: number;
  pattern?: string;
  required?: boolean;
  autoFocus?: boolean;
  suffix?: string;
  trailing?: React.ReactNode;
  className?: string;
}

function Field({
  label,
  value,
  onChange,
  type = 'text',
  autoComplete,
  inputMode,
  maxLength,
  minLength,
  pattern,
  required,
  autoFocus,
  suffix,
  trailing,
  className,
}: FieldProps) {
  const id = useId();
  const locked = useContext(PendingContext);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  return (
    <div className={`auth-field${className ? ` ${className}` : ''}`}>
      <div className="auth-field-box">
        <input
          ref={ref}
          id={id}
          type={type}
          value={value}
          placeholder=" "
          onChange={(event) => onChange(event.target.value)}
          autoComplete={autoComplete}
          inputMode={inputMode}
          maxLength={maxLength}
          minLength={minLength}
          pattern={pattern}
          required={required}
          readOnly={locked}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <label htmlFor={id}>{label}</label>
        {suffix ? <span className="auth-suffix">{suffix}</span> : null}
        {trailing}
      </div>
    </div>
  );
}

function RevealButton({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  const locked = useContext(PendingContext);
  return (
    <button type="button" className="auth-reveal" onClick={onToggle} disabled={locked} aria-label={shown ? 'Hide password' : 'Show password'}>
      {shown ? <EyeOff size={18} aria-hidden /> : <Eye size={18} aria-hidden />}
    </button>
  );
}

function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="auth-error" role="alert">
      {message}
    </p>
  );
}

function LegalNote({ consent = false }: { consent?: boolean }) {
  return (
    <p className="auth-legal-note">
      {consent ? (
        <>
          By creating an account, you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.
        </>
      ) : (
        <>
          <a href="/terms">Terms</a> <span aria-hidden>·</span> <a href="/privacy">Privacy</a>{' '}
          <span aria-hidden>·</span> <a href="mailto:support@quantmail.in">Help</a>
        </>
      )}
    </p>
  );
}

function Primary({ busy, disabled, children }: { busy: boolean; disabled?: boolean; children: React.ReactNode }) {
  return (
    <div className="auth-actions">
      <button type="submit" className="auth-primary" disabled={busy || disabled}>
        {busy ? <Loader2 size={18} className="auth-spin" aria-hidden /> : null}
        <span>{children}</span>
      </button>
    </div>
  );
}

function PasskeyOption({ busy, active, onClick }: { busy: boolean; active: boolean; onClick: () => void }) {
  return (
    <div className="auth-passkey-wrap">
      <div className="auth-divider">
        <span>or</span>
      </div>
      <button type="button" className="auth-passkey" disabled={busy} onClick={onClick}>
        {active ? <Loader2 size={16} className="auth-spin" aria-hidden /> : <KeyRound size={16} aria-hidden />}
        <span>{active ? 'Verifying passkey…' : 'Continue with Passkey'}</span>
      </button>
    </div>
  );
}
