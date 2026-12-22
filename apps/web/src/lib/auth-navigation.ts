/**
 * Pure navigation rules for the web sign-in and password recovery flow.
 * Kept free of React and DOM so the exact same decisions can be unit tested.
 * The native app has its own copy (apps/mobile/src/lib/auth-navigation.ts) because the two apps
 * ship separately and must not import each other.
 */

export const QUANT_DOMAIN = 'quantmail.in';

export type AuthStep =
  | 'welcome'
  | 'signin-id'
  | 'signin-password'
  | 'signin-totp'
  | 'forgot-id'
  | 'reset-password'
  | 'su-handle'
  | 'su-email'
  | 'su-code'
  | 'su-name'
  | 'su-password'
  | 'su-done';

/** Where the person was when they opened password recovery. */
export type RecoveryOrigin = 'identifier' | 'password' | 'direct';

export interface RecoveryContext {
  origin: RecoveryOrigin;
  /** What is typed in the sign-in "Email or username" field. */
  signinIdentifier: string;
  /** What is typed in the recovery "Email or username" field. */
  recoveryIdentifier: string;
}

/** True when the text could name an account: not blank, not only "@", no spaces. */
export function isUsableIdentifier(value: string): boolean {
  const text = value.trim();
  if (!text || /\s/.test(text)) return false;
  const body = text.startsWith('@') ? text.slice(1) : text;
  if (!body) return false;
  if (!body.includes('@')) return true;
  if (text.startsWith('@')) return false;
  const [local, domain, ...rest] = body.split('@');
  return Boolean(local) && Boolean(domain) && rest.length === 0;
}

/** The address shown in the account chip. Empty when the text cannot name an account. */
export function identityLabel(value: string): string {
  const text = value.trim().toLowerCase();
  if (!isUsableIdentifier(text)) return '';
  if (text.startsWith('@')) return `${text.slice(1)}@${QUANT_DOMAIN}`;
  return text.includes('@') ? text : `${text}@${QUANT_DOMAIN}`;
}

export function sameIdentity(a: string, b: string): boolean {
  const left = identityLabel(a);
  return left !== '' && left === identityLabel(b);
}

/**
 * Where leaving recovery lands. Password is only offered again for the account the person
 * already entered; a different or blank recovery address always returns to the address step.
 */
export function recoveryExit(ctx: RecoveryContext): { step: 'signin-id' | 'signin-password'; identifier: string } {
  const typed = ctx.recoveryIdentifier.trim();
  const usable = isUsableIdentifier(typed);
  const signin = ctx.signinIdentifier.trim();
  if (ctx.origin === 'password' && usable && sameIdentity(typed, signin)) {
    return { step: 'signin-password', identifier: signin };
  }
  return { step: 'signin-id', identifier: usable ? typed : signin };
}

const PREVIOUS: Partial<Record<AuthStep, AuthStep>> = {
  'signin-id': 'welcome',
  'signin-password': 'signin-id',
  'signin-totp': 'signin-password',
  'reset-password': 'forgot-id',
  'su-handle': 'welcome',
  'su-email': 'su-handle',
  'su-code': 'su-email',
  'su-name': 'su-code',
  'su-password': 'su-name',
};

/** The step the Back button returns to, or undefined on the first step. */
export function previousStep(step: AuthStep, ctx: RecoveryContext): AuthStep | undefined {
  if (step === 'forgot-id') return recoveryExit(ctx).step;
  return PREVIOUS[step];
}


/**
 * A recovery request is usable only when it names an account and carries the server's request id.
 * The id is opaque and is returned exactly as received; the identifier is the trimmed address it was sent for.
 */
export function recoveryRequest(
  identifier: string,
  resetId: unknown,
): { identifier: string; resetId: string } | null {
  if (typeof resetId !== 'string' || !resetId.trim()) return null;
  if (!isUsableIdentifier(identifier)) return null;
  return { identifier: identifier.trim(), resetId };
}
