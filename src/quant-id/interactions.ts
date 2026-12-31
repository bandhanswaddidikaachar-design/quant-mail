/**
 * Quant ID login and consent pages, mounted at /oidc/interaction/:uid,
 * plus the external CSP-clean passkey browser script at /oidc/passkey.js.
 *
 * GET  /oidc/passkey.js                            serves WebAuthn ceremony script (script-src 'self')
 * GET  /oidc/interaction/:uid                      renders the Obsidian Dark login or consent page
 * POST /oidc/interaction/:uid/login                checks the QuantMail password
 * POST /oidc/interaction/:uid/passkey/options      issues WebAuthn passkey request options (JSON)
 * POST /oidc/interaction/:uid/passkey              verifies WebAuthn passkey assertion and finishes login
 * POST /oidc/interaction/:uid/choose               picks (or forgets) an account of this browser
 * POST /oidc/interaction/:uid/confirm              records consent in a Grant
 * POST /oidc/interaction/:uid/switch               restarts the request at the account chooser
 * POST /oidc/interaction/:uid/abort                ends the request with access_denied
 *
 * POSTs must be at most 16 KiB and come from the issuer's own origin.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type Provider from 'oidc-provider';
import type { InteractionDetails } from 'oidc-provider';

import {
  canonicalQuantMailAddress,
  markAccountSignedOut,
  readAccountsCookie,
  removeRememberedAccount,
  renderAccountChooserPage,
  shouldSkipSingleAccountChooser,
  upsertRememberedAccount,
  writeAccountsCookie,
  type RememberedAccount,
} from './chooser.js';
import type { QuantIdAccount, QuantIdAccountPort } from './config.js';
import { QUANT_ID_MOUNT } from './config.js';
import { clientIp, type LoginThrottle } from './rate-limit.js';
import { consentScopes, describeScope } from './scopes.js';
import type { TotpStore } from './totp.js';

const MAX_BODY_BYTES = 16 * 1024;
const UID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:$/;
const PENDING_TOTP_TTL_MS = 5 * 60 * 1000;
const MAX_TOTP_FAILURES = 5;
const TOTP_UNAVAILABLE_MESSAGE = 'Two-factor verification is temporarily unavailable. Try again.';
/** A remembered account stays signed in as long as a provider session would. */
const SIGNED_IN_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

type TotpStatus = 'enabled' | 'disabled' | 'unavailable';

function readTotpStatus(deps: QuantIdInteractionDeps, accountId: string): TotpStatus {
  if (!deps.totp) return 'disabled';
  try {
    return deps.totp.isEnabled(accountId) ? 'enabled' : 'disabled';
  } catch {
    return 'unavailable';
  }
}

function requiresFreshAuthentication(details: InteractionDetails): { promptLogin: boolean; hasMaxAge: boolean; required: boolean } {
  const prompts = String(details.params['prompt'] ?? '')
    .split(' ')
    .filter(Boolean);
  const reasons = Array.isArray(details.prompt.reasons) ? details.prompt.reasons : [];
  const promptLogin = prompts.includes('login') || reasons.includes('login_prompt');
  const hasMaxAge = details.params['max_age'] !== undefined || reasons.includes('max_age');
  const required = promptLogin || hasMaxAge || reasons.includes('id_token_hint');
  return { promptLogin, hasMaxAge, required };
}

const PASSKEY_BROWSER_SCRIPT = `'use strict';
(function () {
  var btn = document.querySelector('[data-quantid="passkey-button"]');
  var form = document.querySelector('[data-quantid="passkey-form"]');
  var errorEl = document.querySelector('[data-quantid="login-error"]');
  if (!btn || !form) return;

  var optionsUrl = btn.getAttribute('data-options-url') || '';
  var challengeInput = form.querySelector('input[name="challengeId"]');
  var credentialInput = form.querySelector('input[name="credentialJson"]');
  var identifierInput = document.getElementById('identifier');
  var conditionalAbort = null;
  var busy = false;

  function showError(message) {
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    if (!errorEl) return;
    errorEl.textContent = '';
    errorEl.hidden = true;
  }

  function setBusy(active) {
    busy = active;
    btn.disabled = active;
    btn.setAttribute('aria-busy', active ? 'true' : 'false');
    var labelEl = btn.querySelector('[data-quantid="passkey-label"]');
    if (labelEl) {
      labelEl.textContent = active ? 'Verifying passkey...' : 'Continue with Passkey';
    }
  }

  function b64uToBytes(value) {
    var base64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
    var pad = (4 - (base64.length % 4)) % 4;
    var binary = atob(base64 + '='.repeat(pad));
    var out = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }

  function bytesToB64u(buffer) {
    var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    var binary = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/g, '');
  }

  function preparePublicKey(raw) {
    var pk = Object.assign({}, raw);
    pk.challenge = b64uToBytes(raw.challenge);
    if (Array.isArray(raw.allowCredentials)) {
      pk.allowCredentials = raw.allowCredentials.map(function (item) {
        return Object.assign({}, item, { id: b64uToBytes(item.id) });
      });
    }
    return pk;
  }

  function encodeAssertion(cred) {
    var resp = cred.response;
    var encoded = {
      id: cred.id,
      rawId: bytesToB64u(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: bytesToB64u(resp.clientDataJSON),
        authenticatorData: bytesToB64u(resp.authenticatorData),
        signature: bytesToB64u(resp.signature),
      },
    };
    if (cred.authenticatorAttachment) {
      encoded.authenticatorAttachment = cred.authenticatorAttachment;
    }
    if (resp.userHandle && resp.userHandle.byteLength > 0) {
      encoded.response.userHandle = bytesToB64u(resp.userHandle);
    }
    return encoded;
  }

  function fetchOptions() {
    return fetch(optionsUrl, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          throw new Error((body && body.error) || 'Passkey sign-in is unavailable.');
        }
        if (!body || !body.challengeId || !body.publicKey) {
          throw new Error('Invalid passkey challenge from server.');
        }
        return body;
      });
    });
  }

  function submitAssertion(challengeId, cred) {
    if (!challengeInput || !credentialInput) return;
    challengeInput.value = challengeId;
    credentialInput.value = JSON.stringify(encodeAssertion(cred));
    form.submit();
  }

  btn.addEventListener('click', function () {
    if (busy) return;
    if (!window.PublicKeyCredential || !navigator.credentials || typeof navigator.credentials.get !== 'function') {
      showError('Passkeys are not supported in this browser. Sign in with your password instead.');
      return;
    }
    if (conditionalAbort) {
      conditionalAbort.abort();
      conditionalAbort = null;
    }
    clearError();
    setBusy(true);
    var activeChallengeId = '';
    fetchOptions()
      .then(function (payload) {
        activeChallengeId = payload.challengeId;
        return navigator.credentials.get({ publicKey: preparePublicKey(payload.publicKey) });
      })
      .then(function (cred) {
        if (!cred || cred.type !== 'public-key') {
          throw new Error("We couldn't verify that passkey.");
        }
        submitAssertion(activeChallengeId, cred);
      })
      .catch(function (err) {
        setBusy(false);
        if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
          showError('Passkey sign-in was cancelled.');
          return;
        }
        showError((err && err.message) || "We couldn't sign you in with that passkey.");
      });
  });

  if (
    identifierInput &&
    window.PublicKeyCredential &&
    typeof window.PublicKeyCredential.isConditionalMediationAvailable === 'function' &&
    navigator.credentials &&
    typeof navigator.credentials.get === 'function'
  ) {
    window.PublicKeyCredential.isConditionalMediationAvailable()
      .then(function (available) {
        if (!available || busy) return;
        conditionalAbort = typeof AbortController === 'function' ? new AbortController() : null;
        return fetchOptions().then(function (payload) {
          var getOpts = {
            publicKey: preparePublicKey(payload.publicKey),
            mediation: 'conditional',
          };
          if (conditionalAbort) getOpts.signal = conditionalAbort.signal;
          return navigator.credentials.get(getOpts).then(function (cred) {
            if (cred && cred.type === 'public-key') {
              submitAssertion(payload.challengeId, cred);
            }
          });
        });
      })
      .catch(function () {
        // Ignore silent cancellation / unsupported mediation errors.
      });
  }
})();
`;

const INTERACTION_BROWSER_SCRIPT = `'use strict';
(function () {
  var toggle = document.querySelector('[data-quantid="password-toggle"]');
  var input = document.getElementById('password');
  if (!toggle || !input) return;
  var labelEl = toggle.querySelector('[data-quantid="password-toggle-label"]');
  function setShown(shown) {
    input.type = shown ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', shown ? 'true' : 'false');
    toggle.setAttribute('aria-label', shown ? 'Hide password' : 'Show password');
    toggle.setAttribute('title', shown ? 'Hide password' : 'Show password');
    if (labelEl) labelEl.textContent = shown ? 'Hide' : 'Show';
  }
  toggle.addEventListener('click', function () {
    setShown(input.type === 'password');
    input.focus();
  });
  setShown(false);
})();
`;

export function sendInteractionScript(req: IncomingMessage, res: ServerResponse): void {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Method not allowed');
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(INTERACTION_BROWSER_SCRIPT);
}

export function sendPasskeyScript(req: IncomingMessage, res: ServerResponse): void {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Method not allowed');
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(PASSKEY_BROWSER_SCRIPT);
}

export interface QuantIdPendingTotp {
  accountId: string;
  expiresAt: number;
  failures: number;
  returnTo?: string;
}

export type QuantIdPendingTotpMap = Map<string, QuantIdPendingTotp>;

export interface QuantIdLoginEvent {
  account: QuantIdAccount;
  method: 'password' | 'totp' | 'recovery_code' | 'passkey' | 'chooser';
  req: IncomingMessage;
  res: ServerResponse;
}

export interface QuantIdInteractionDeps {
  accounts: QuantIdAccountPort;
  throttle: LoginThrottle;
  trustProxy: boolean;
  /** Display name for a client_id. */
  clientName(clientId: string): string;
  /** TOTP store sharing the provider database; absent disables the TOTP gate. */
  totp?: TotpStore;
  /** Signing secret for `__Host-qid_accounts` (config.cookieKeys[0]). */
  accountsCookieSecret?: string;
  /** Pending TOTP challenges keyed by interaction uid (shared with standalone login). */
  pendingTotp?: QuantIdPendingTotpMap;
  now?: () => number;
  /** Unix seconds; a sign-in remembered before this was revoked and needs the password again. */
  sessionsValidAfter?(accountId: string): number;
  /** The account the SSO cookie says is signed in to QuantMail in this browser. */
  browserAccount?(req: IncomingMessage): { account: QuantIdAccount; authenticatedAt: number } | null;
  /** Ids of accounts signed out in this browser. */
  signedOut?(req: IncomingMessage): readonly string[];
  signOutBrowserAccount?(req: IncomingMessage, res: ServerResponse, accountId: string): void;
  /** Detaches the browser's provider session from the interaction so another account can finish it. */
  releaseProviderSession?(provider: Provider, req: IncomingMessage, res: ServerResponse, uid: string): Promise<void>;
  /** The scopes of `resource` this client may be granted. */
  resourceScopes?(clientId: string, resource: string): string[];
  /** Origin of the QuantMail web app, which owns sign-up. */
  webOrigin?: string;
  /** Canonical QuantMail domain displayed for handles (defaults to quantmail.in). */
  mailDomain?: string;
  /** Called after a login completes (activity logging, SSO cookie, ...). */
  onLoginSuccess?(event: QuantIdLoginEvent): void | Promise<void>;
}

const fallbackPendingTotp: QuantIdPendingTotpMap = new Map();

export function clearPendingTotp(map: QuantIdPendingTotpMap | undefined, accountId?: string): void {
  const target = map ?? fallbackPendingTotp;
  if (!accountId) {
    target.clear();
    return;
  }
  for (const [key, pending] of target) {
    if (pending.accountId === accountId) target.delete(key);
  }
}

/** Append a Set-Cookie header without clobbering headers already queued on the response. */
export function appendSetCookie(res: ServerResponse, cookie: string): void {
  const existing = res.getHeader('Set-Cookie');
  const list: string[] =
    existing === undefined
      ? []
      : Array.isArray(existing)
        ? existing.map((item) => String(item))
        : [String(existing)];
  res.setHeader('Set-Cookie', [...list, cookie]);
}

/** Escape small standalone-page copy. */
export const escapeHtml = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function nowMs(deps: Pick<QuantIdInteractionDeps, 'now'>): number {
  return (deps.now ?? Date.now)();
}

function pendingMap(deps: QuantIdInteractionDeps): QuantIdPendingTotpMap {
  return deps.pendingTotp ?? fallbackPendingTotp;
}

function getPendingTotp(deps: QuantIdInteractionDeps, uid: string): QuantIdPendingTotp | null {
  const map = pendingMap(deps);
  const pending = map.get(uid);
  if (!pending) return null;
  if (pending.expiresAt <= nowMs(deps)) {
    map.delete(uid);
    return null;
  }
  return pending;
}

function avatarRevOf(deps: QuantIdInteractionDeps, accountId: string): { avatarRev?: number } {
  const avatar = deps.accounts.avatarInfo?.(accountId);
  return avatar?.hasAvatar ? { avatarRev: avatar.rev } : {};
}

/** Accounts of this browser only: the remembered-accounts cookie plus the QuantMail SSO account. */
function readRemembered(req: IncomingMessage, deps: QuantIdInteractionDeps): RememberedAccount[] {
  const secret = deps.accountsCookieSecret;
  if (!secret) return [];
  let accounts = readAccountsCookie(req.headers.cookie, secret);
  const current = deps.browserAccount?.(req);
  if (current) {
    const known = accounts.find((entry) => entry.sub === current.account.id);
    if (!known || !known.active || (known.lastUsedAt ?? 0) < current.authenticatedAt) {
      accounts = upsertRememberedAccount(accounts, {
        sub: current.account.id,
        email: canonicalQuantMailAddress(current.account, deps.mailDomain),
        name: current.account.displayName,
        handle: current.account.handle,
        ...avatarRevOf(deps, current.account.id),
      }).map((entry) => (entry.sub === current.account.id ? { ...entry, lastUsedAt: current.authenticatedAt } : entry));
    }
  }
  // A cookie alone never proves a sign-in still stands: check revocation, sign-out and age.
  const signedOut = new Set(deps.signedOut?.(req) ?? []);
  return accounts.map((entry) => {
    const live = entry.handle === undefined ? deps.accounts.findAccount(entry.sub) : null;
    const handle = entry.handle ?? live?.handle;
    const displayEmail = canonicalQuantMailAddress(
      { email: entry.email, ...(handle !== undefined ? { handle } : {}) },
      deps.mailDomain,
    );
    const normalized: RememberedAccount = {
      ...entry,
      email: displayEmail,
      ...(handle !== undefined ? { handle } : {}),
    };
    if (!normalized.active) return normalized;
    const lastUsedAt = normalized.lastUsedAt ?? 0;
    const validAfter = deps.sessionsValidAfter?.(normalized.sub) ?? 0;
    const stale =
      signedOut.has(normalized.sub) ||
      (validAfter > 0 && Math.floor(lastUsedAt / 1000) < validAfter) ||
      nowMs(deps) - lastUsedAt > SIGNED_IN_MAX_AGE_MS;
    return stale ? { ...normalized, active: false } : normalized;
  });
}

export function setRememberedAccountCookie(
  req: IncomingMessage,
  res: ServerResponse,
  secret: string,
  account: QuantIdAccount,
  avatarInfo?: { rev: number; hasAvatar: boolean } | null,
  mailDomain?: string,
): RememberedAccount[] {
  const existing = readAccountsCookie(req.headers.cookie, secret);
  const updated = upsertRememberedAccount(
    existing,
    {
      sub: account.id,
      email: canonicalQuantMailAddress(account, mailDomain),
      name: account.displayName,
      handle: account.handle,
      ...(avatarInfo && avatarInfo.hasAvatar ? { avatarRev: avatarInfo.rev } : {}),
    },
    true,
  );
  appendSetCookie(res, writeAccountsCookie(updated, secret));
  return updated;
}

export function markRememberedSignedOutCookie(
  req: IncomingMessage,
  res: ServerResponse,
  secret: string,
  accountId: string,
): void {
  const existing = readAccountsCookie(req.headers.cookie, secret);
  if (!existing.some((entry) => entry.sub === accountId)) return;
  const updated = markAccountSignedOut(existing, accountId);
  appendSetCookie(res, writeAccountsCookie(updated, secret));
}

function rememberLogin(
  req: IncomingMessage,
  res: ServerResponse,
  deps: QuantIdInteractionDeps,
  account: QuantIdAccount,
): void {
  if (!deps.accountsCookieSecret) return;
  const avatar = deps.accounts.avatarInfo?.(account.id) ?? null;
  setRememberedAccountCookie(req, res, deps.accountsCookieSecret, account, avatar, deps.mailDomain);
}

function signupUrl(deps: QuantIdInteractionDeps, issuer: string, uid: string): string {
  const back = `${new URL(issuer).origin}${QUANT_ID_MOUNT}/interaction/${uid}`;
  return `${deps.webOrigin ?? 'https://quantmail.in'}/?auth=signup&continue=${encodeURIComponent(back)}`;
}

function sendChooserResponse(
  req: IncomingMessage,
  res: ServerResponse,
  clientName: string,
  accounts: RememberedAccount[],
  details: InteractionDetails,
  createAccountUrl: string,
  mailDomain?: string,
  status = 200,
): void {
  const html = renderAccountChooserPage({
    clientName,
    accounts,
    actionBase: `${QUANT_ID_MOUNT}/interaction/${details.uid}`,
    uid: details.uid,
    signupUrl: createAccountUrl,
    ...(mailDomain ? { mailDomain } : {}),
  });
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action ${formActionSources(details)}; frame-ancestors 'none'; base-uri 'none'`,
  );
  if ((req.method ?? 'GET').toUpperCase() === 'HEAD') {
    res.end();
    return;
  }
  res.end(html);
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function formActionSources(details: InteractionDetails | null): string {
  const sources = ["'self'"];
  const redirectUri = details?.params['redirect_uri'];
  if (typeof redirectUri === 'string' && URL.canParse(redirectUri)) {
    const url = new URL(redirectUri);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      sources.push(url.origin);
    } else if (SCHEME_PATTERN.test(url.protocol)) {
      sources.push(url.protocol);
    }
  }
  return sources.join(' ');
}

const QUANTID_MARK_SVG = `<svg class="qid-mark" width="32" height="32" viewBox="0 0 512 512" fill="none" aria-hidden="true">
<defs><linearGradient id="qid-orbit-mark" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7C5CFF"/><stop offset="0.55" stop-color="#4F8BFF"/><stop offset="1" stop-color="#22D3EE"/></linearGradient></defs>
<rect width="512" height="512" rx="112" fill="#141821"/>
<rect x="10" y="10" width="492" height="492" rx="102" fill="none" stroke="#FFFFFF" stroke-opacity="0.10" stroke-width="6"/>
<circle cx="256" cy="242" r="122" fill="none" stroke="url(#qid-orbit-mark)" stroke-width="54"/>
<path d="M320 312L392 390" fill="none" stroke="url(#qid-orbit-mark)" stroke-width="54" stroke-linecap="round"/>
<circle cx="352" cy="110" r="24" fill="#22D3EE"/>
<circle cx="146" cy="356" r="17" fill="#7C5CFF"/>
<circle cx="256" cy="242" r="26" fill="#F3F4F6"/>
<circle cx="256" cy="242" r="12" fill="#0B0D12"/>
</svg>`;

const PASSKEY_ICON_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<circle cx="9" cy="7.5" r="3.5"/>
<path d="M2.5 20c0-3.2 2.9-5.5 6.5-5.5 1.4 0 2.7.35 3.75.95"/>
<circle cx="17.5" cy="14.5" r="2.5"/>
<path d="M19.5 16.2L22 18.7V21h-2.3l-1-1h-1.4"/>
</svg>`;

const INTERACTION_CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100%}
body{
  font-family:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,sans-serif;
  background:#0B0D12;
  background-image:radial-gradient(ellipse 80% 50% at 50% -10%,rgba(59,130,246,.16),transparent 70%);
  color:#F3F4F6;
  min-height:100dvh;
  display:flex;
  align-items:center;
  justify-content:center;
  padding:24px 16px;
  -webkit-font-smoothing:antialiased;
}
.qid-shell{width:100%;max-width:416px}
.qid-card{
  background:#141821;
  border:1px solid #232836;
  border-radius:16px;
  padding:28px 24px 24px;
  box-shadow:0 24px 64px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.03) inset;
}
.qid-header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px}
.qid-brand{display:flex;align-items:center;gap:10px}
.qid-brand-text{display:flex;flex-direction:column}
.qid-brand-name{font-size:16px;font-weight:700;letter-spacing:-0.02em;color:#F9FAFB}
.qid-brand-sub{font-size:12px;color:#9CA3AF}
.qid-mark{flex-shrink:0;border-radius:9px}
.qid-client-badge{
  display:inline-flex;align-items:center;gap:6px;
  min-width:0;max-width:100%;padding:5px 10px;border-radius:999px;
  background:#1B202C;border:1px solid #2A3142;
  font-size:12px;font-weight:500;color:#D1D5DB;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.qid-client-dot{width:6px;height:6px;border-radius:50%;background:#3B82F6;flex-shrink:0}
h1{margin:0 0 6px;font-size:21px;font-weight:600;letter-spacing:-0.02em;color:#F9FAFB}
.qid-lead{margin:0 0 20px;font-size:14px;line-height:1.5;color:#9CA3AF}
.qid-lead strong{color:#F3F4F6;font-weight:600}
.error{
  margin:0 0 16px;padding:11px 13px;border-radius:10px;
  background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.38);
  color:#FCA5A5;font-size:13.5px;line-height:1.45;
}
.error[hidden]{display:none}
.qid-field{margin-bottom:14px}
label{display:block;margin:0 0 6px;font-size:13px;font-weight:500;color:#D1D5DB}
input:not([type="hidden"]){
  width:100%;min-height:48px;padding:12px 14px;
  border-radius:10px;border:1px solid #232836;background:#0F131B;
  color:#F9FAFB;font-size:16px;line-height:1.35;
  transition:border-color .15s ease,box-shadow .15s ease;
}
input:not([type="hidden"])::placeholder{color:#9CA3AF}
.qid-password-wrap{position:relative}
.qid-password-wrap input{padding-right:68px}
.qid-reveal{
  position:absolute;top:50%;right:4px;transform:translateY(-50%);
  min-width:52px;min-height:44px;padding:0 10px;
  display:inline-flex;align-items:center;justify-content:center;
  border:1px solid transparent;border-radius:8px;background:transparent;
  color:#9CA3AF;font-family:inherit;font-size:12px;font-weight:600;
  cursor:pointer;transition:background-color .15s ease,color .15s ease;
}
.qid-reveal:hover{background:#1B202C;color:#F3F4F6}
.qid-reveal:focus-visible{outline:2px solid #60A5FA;outline-offset:2px}
input:not([type="hidden"]):focus{
  outline:none;border-color:#3B82F6;
  box-shadow:0 0 0 3px rgba(59,130,246,.22);
}
.qid-btn{
  width:100%;min-height:44px;padding:10px 16px;
  border-radius:10px;border:1px solid transparent;
  font-family:inherit;font-size:14px;font-weight:600;line-height:1.25;
  display:inline-flex;align-items:center;justify-content:center;gap:8px;
  cursor:pointer;transition:background-color .15s ease,border-color .15s ease,transform .1s ease;
}
.qid-btn:active{transform:translateY(.5px)}
.qid-btn:focus-visible{outline:2px solid #60A5FA;outline-offset:2px}
.qid-btn:disabled{opacity:.6;cursor:wait}
.qid-btn-primary{background:#2F6FEB;color:#FFFFFF}
.qid-btn-primary:hover:not(:disabled){background:#2563EB}
.qid-btn-passkey{
  background:linear-gradient(180deg,#1F293D 0%,#171E2C 100%);
  border-color:#33415C;color:#F3F4F6;margin-bottom:4px;
}
.qid-btn-passkey:hover:not(:disabled){background:#232E45;border-color:#4B638E}
.qid-btn-passkey svg{color:#60A5FA;flex-shrink:0}
.qid-btn-ghost{
  margin-top:10px;background:transparent;border-color:#232836;color:#9CA3AF;
}
.qid-btn-ghost:hover:not(:disabled){background:#1B202C;color:#E5E7EB;border-color:#2F374A}
.qid-divider{
  display:flex;align-items:center;gap:12px;margin:16px 0;
  font-size:12px;color:#9CA3AF;text-transform:uppercase;letter-spacing:.04em;
}
.qid-divider::before,.qid-divider::after{content:"";flex:1;height:1px;background:#232836}
.qid-scopes{
  margin:0 0 18px;padding:12px 14px;list-style:none;
  background:#0F131B;border:1px solid #232836;border-radius:10px;
}
.qid-scopes li{
  display:flex;align-items:flex-start;gap:8px;
  padding:5px 0;font-size:13.5px;color:#E5E7EB;word-break:break-word;
}
.qid-scopes li::before{content:"•";color:#60A5FA;font-weight:700}
.qid-actions{display:flex;flex-direction:column;gap:0}
.qid-who{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 16px;padding:4px 8px 4px 14px;border:1px solid #232836;border-radius:999px;font-size:13.5px;color:#E5E7EB}
.qid-who span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.qid-who form{margin:0;flex-shrink:0}
.qid-link-btn{min-height:44px;padding:0 8px;border:0;background:transparent;color:#93C5FD;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer}
.qid-link-btn:focus-visible{outline:2px solid #60A5FA;outline-offset:2px;border-radius:4px}
.qid-scope-detail{color:#9CA3AF;font-size:12.5px}
.qid-note{margin:0 0 12px;font-size:13px;line-height:1.5;color:#9CA3AF}
.qid-note a{color:#93C5FD}
.qid-links{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 12px;margin:8px 0 0;font-size:13px}
.qid-links a,.qid-footer a{color:#93C5FD;text-decoration:none}
.qid-links a{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;padding:0 2px}
.qid-links a:hover,.qid-footer a:hover{text-decoration:underline}
.qid-links a:focus-visible,.qid-footer a:focus-visible{outline:2px solid #60A5FA;outline-offset:2px;border-radius:4px}
.qid-footer{
  display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:0 4px;
  margin:14px 0 0;text-align:center;font-size:12.5px;line-height:1.5;color:#9CA3AF;
}
.qid-footer-links{display:inline-flex;align-items:center;justify-content:center;gap:4px;white-space:nowrap}
.qid-footer a{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;padding:0 6px;font-size:13px}
@media (max-width:460px){
  .qid-card{padding:22px 18px 20px;border-radius:14px}
  .qid-header{flex-wrap:wrap}
  .qid-footer{flex-direction:column;gap:2px}
  .qid-footer-lead-sep{display:none}
}
`;

function sendPage(
  res: ServerResponse,
  status: number,
  title: string,
  body: string,
  details: InteractionDetails | null,
  options?: { clientName?: string; includePasskeyScript?: boolean },
): void {
  const badge = options?.clientName
    ? `<span class="qid-client-badge" title="${escapeHtml(options.clientName)}"><span class="qid-client-dot"></span>${escapeHtml(options.clientName)}</span>`
    : '';
  const passkeyScript = options?.includePasskeyScript
    ? `<script src="${QUANT_ID_MOUNT}/passkey.js" defer></script>`
    : '';
  const titleText = `${escapeHtml(title)} · QuantID`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0B0D12">
<meta name="description" content="Sign in with your QuantID account to continue to Quantrinity apps.">
<meta property="og:title" content="${titleText}">
<meta property="og:description" content="Sign in with your QuantID account to continue to Quantrinity apps.">
<meta property="og:type" content="website">
<title>${titleText}</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<style>${INTERACTION_CSS}</style>
<script src="${QUANT_ID_MOUNT}/interaction.js" defer></script>
${passkeyScript}
</head>
<body>
<main class="qid-shell">
<section class="qid-card">
<header class="qid-header">
<div class="qid-brand">
${QUANTID_MARK_SVG}
<div class="qid-brand-text">
<span class="qid-brand-name">QuantID</span>
<span class="qid-brand-sub">Single Sign-On</span>
</div>
</div>
${badge}
</header>
<h1>${escapeHtml(title)}</h1>
${body}
</section>
<nav class="qid-footer" aria-label="Legal and help">
<span>Protected by QuantID SSO (PKCE)</span>
<span class="qid-footer-lead-sep" aria-hidden="true">&middot;</span>
<span class="qid-footer-links">
<a href="https://quantmail.in/terms">Terms</a>
<span aria-hidden="true">&middot;</span>
<a href="https://quantmail.in/privacy">Privacy</a>
<span aria-hidden="true">&middot;</span>
<a href="mailto:support@quantmail.in">Help</a>
</span>
</nav>
</main>
</body>
</html>`;
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  // same-origin keeps the Origin header on our own form posts (no-referrer would send "null").
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; connect-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'unsafe-inline'; form-action ${formActionSources(details)}; frame-ancestors 'none'; base-uri 'none'`,
  );
  if (res.req?.method?.toUpperCase() === 'HEAD') {
    res.end();
    return;
  }
  res.end(html);
}

function sendJsonResponse(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers?: Record<string, string>,
): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (headers) {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

/** Render a standalone QuantID page (same Obsidian styling and mark as the interaction pages). */
export function sendStandaloneQuantIdPage(
  res: ServerResponse,
  status: number,
  title: string,
  body: string,
): void {
  sendPage(res, status, title, body, null);
}

function loginPage(
  res: ServerResponse,
  details: InteractionDetails,
  clientName: string,
  passkeyEnabled: boolean,
  createAccountUrl: string,
  status = 200,
  error?: string,
  prefillIdentifier = '',
): void {
  const uidEscaped = escapeHtml(details.uid);
  const errorBox = error
    ? `<p class="error" role="alert" data-quantid="login-error">${escapeHtml(error)}</p>`
    : '<p class="error" role="alert" data-quantid="login-error" hidden></p>';
  const passkeySection = passkeyEnabled
    ? `<button type="button" class="qid-btn qid-btn-passkey" data-quantid="passkey-button" data-options-url="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/passkey/options">${PASSKEY_ICON_SVG}<span data-quantid="passkey-label">Continue with Passkey</span></button>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/passkey" data-quantid="passkey-form" hidden>
<input type="hidden" name="challengeId" value="">
<input type="hidden" name="credentialJson" value="">
</form>
<div class="qid-divider"><span>or sign in with password</span></div>`
    : '';
  const body = `<p class="qid-lead">Sign in with your QuantID account to continue to <strong>${escapeHtml(clientName)}</strong>.</p>
${errorBox}
${passkeySection}
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/login" data-quantid="login-form">
<div class="qid-field">
<label for="identifier">Email or handle</label>
<input id="identifier" name="identifier" autocomplete="${passkeyEnabled ? 'username webauthn' : 'username'}" placeholder="you@quantmail.in"${prefillIdentifier ? ` value="${escapeHtml(prefillIdentifier)}"` : ''} required autofocus>
</div>
<div class="qid-field">
<label for="password">Password</label>
<div class="qid-password-wrap">
<input id="password" name="password" type="password" autocomplete="current-password" placeholder="Enter your password" required>
<button type="button" class="qid-reveal" data-quantid="password-toggle" aria-label="Show password" aria-pressed="false" title="Show password"><span data-quantid="password-toggle-label">Show</span></button>
</div>
</div>
<button type="submit" class="qid-btn qid-btn-primary">Sign in</button>
</form>
<p class="qid-links"><a href="https://quantmail.in/?auth=forgot">Forgot password?</a><a href="${escapeHtml(createAccountUrl)}" data-quantid="create-account">Create account</a></p>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/abort" data-quantid="abort-form"><button type="submit" class="qid-btn qid-btn-ghost">Cancel</button></form>`;
  sendPage(res, status, 'Sign in', body, details, {
    clientName,
    includePasskeyScript: passkeyEnabled,
  });
}

function totpChallengePage(
  res: ServerResponse,
  details: InteractionDetails,
  clientName: string,
  status = 200,
  error?: string,
): void {
  const uidEscaped = escapeHtml(details.uid);
  const errorBox = error
    ? `<p class="error" role="alert" data-quantid="totp-error">${escapeHtml(error)}</p>`
    : '<p class="error" role="alert" data-quantid="totp-error" hidden></p>';
  const body = `<p class="qid-lead">Enter the 6-digit code from your authenticator app to finish signing in to <strong>${escapeHtml(clientName)}</strong>.</p>
${errorBox}
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/totp" data-quantid="totp-form">
<div class="qid-field">
<label for="totp-code">Authenticator code</label>
<input id="totp-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,9}" maxlength="16" placeholder="123456" required autofocus>
</div>
<button type="submit" class="qid-btn qid-btn-primary">Verify code</button>
</form>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/totp" data-quantid="recovery-form">
<input type="hidden" name="mode" value="recovery">
<div class="qid-field">
<label for="recovery-code">Use a recovery code</label>
<input id="recovery-code" name="recovery" type="text" autocomplete="one-time-code" placeholder="XXXX-XXXX-XXXX" maxlength="32">
</div>
<button type="submit" class="qid-btn qid-btn-ghost">Use a recovery code</button>
</form>`;
  sendPage(res, status, 'Two-factor verification', body, details, { clientName });
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function returnDestination(details: InteractionDetails): string {
  const redirectUri = details.params['redirect_uri'];
  if (typeof redirectUri !== 'string' || !URL.canParse(redirectUri)) return '';
  const url = new URL(redirectUri);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : 'the app on this device';
}

const OIDC_SCOPES = ['openid', 'email', 'profile', 'offline_access'];

function consentPage(
  res: ServerResponse,
  details: InteractionDetails,
  clientName: string,
  account: QuantIdAccount | null,
  allowedResourceScopes: (resource: string) => string[],
  mailDomain?: string,
): void {
  const promptDetails = details.prompt.details;
  // Everything the request asks for, not only what is new: an app connected before would
  // otherwise be approved again against an empty list.
  const requested = String(details.params['scope'] ?? '').split(' ').filter(Boolean);
  const rows = consentScopes(
    [...new Set([...requested.filter((scope) => OIDC_SCOPES.includes(scope)), ...stringList(promptDetails['missingOIDCScope'])])],
    stringList(promptDetails['missingOIDCClaims']),
  ).map((scope) => ({ scope, ...describeScope(scope) }));
  const resources = new Map<string, Set<string>>();
  const add = (indicator: string, scopes: string[]): void => {
    if (scopes.length > 0) resources.set(indicator, new Set([...(resources.get(indicator) ?? []), ...scopes]));
  };
  const resourceParam = details.params['resource'];
  for (const indicator of stringList(Array.isArray(resourceParam) ? resourceParam : [resourceParam])) {
    const allowed = allowedResourceScopes(indicator);
    add(indicator, requested.filter((scope) => allowed.includes(scope)));
  }
  const missing = promptDetails['missingResourceScopes'];
  if (missing && typeof missing === 'object') {
    for (const [indicator, scopes] of Object.entries(missing as Record<string, unknown>)) add(indicator, stringList(scopes));
  }
  for (const [indicator, scopes] of resources) {
    const host = URL.canParse(indicator) ? new URL(indicator).host : indicator;
    for (const scope of scopes) {
      const text = describeScope(scope);
      rows.push({ scope, title: text.title, detail: text.detail ? `${text.detail} (${host})` : host });
    }
  }
  const uidEscaped = escapeHtml(details.uid);
  const app = escapeHtml(clientName);
  const list = rows.length
    ? `<ul class="qid-scopes">${rows
        .map(
          (row) =>
            `<li data-scope="${escapeHtml(row.scope)}"><span><strong>${escapeHtml(row.title)}</strong>${row.detail ? `<br><span class="qid-scope-detail">${escapeHtml(row.detail)}</span>` : ''}</span></li>`,
        )
        .join('')}</ul>`
    : '';
  const who = account
    ? `<div class="qid-who"><span data-quantid="consent-account">${escapeHtml(canonicalQuantMailAddress(account, mailDomain))}</span>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/switch" data-quantid="switch-form"><button type="submit" class="qid-link-btn">Switch account</button></form></div>`
    : '';
  const destination = returnDestination(details);
  // PLACEHOLDER: a legal notice about how the app handles this data belongs above the buttons.
  // Nothing is shown until the owner supplies the wording.
  const body = `${who}
<p class="qid-lead"><strong>${app}</strong> will get:</p>
${list}
${destination ? `<p class="qid-note">You will be sent back to <strong>${escapeHtml(destination)}</strong>. You can remove this access at any time in <a href="/account" target="_blank" rel="noopener">your QuantID account</a>.</p>` : ''}
<div class="qid-actions">
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/confirm" data-quantid="consent-form">
<button type="submit" class="qid-btn qid-btn-primary">Allow</button>
</form>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/abort" data-quantid="abort-form">
<button type="submit" class="qid-btn qid-btn-ghost">Cancel</button>
</form>
</div>`;
  sendPage(res, 200, `Allow ${clientName}?`, body, details, { clientName });
}

/** Restarts the same authorization request at the account chooser. */
function switchAccount(res: ServerResponse, details: InteractionDetails): void {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(details.params)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' || typeof item === 'number') params.append(key, String(item));
    }
  }
  const prompts = (params.get('prompt') ?? '').split(' ').filter((p) => p && p !== 'select_account');
  params.set('prompt', [...prompts, 'select_account'].join(' '));
  res.statusCode = 303;
  res.setHeader('Location', `${QUANT_ID_MOUNT}/auth?${params.toString()}`);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') {
    throw new HttpError(415, 'Expected a form submission');
  }
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, 'Request body is too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request body is too large');
    chunks.push(buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** Reject cross-site form posts. Browsers send Origin on every POST form submission. */
function assertSameOrigin(req: IncomingMessage, issuer: string): void {
  const expected = new URL(issuer).origin;
  const origin = req.headers['origin'];
  if (typeof origin === 'string' && origin !== 'null') {
    if (origin === expected) return;
    throw new HttpError(403, 'Cross-origin request refused');
  }
  const referer = req.headers['referer'];
  if (typeof referer === 'string' && URL.canParse(referer) && new URL(referer).origin === expected) return;
  throw new HttpError(403, 'Cross-origin request refused');
}

async function confirmConsent(provider: Provider, req: IncomingMessage, res: ServerResponse, details: InteractionDetails): Promise<void> {
  const accountId = details.session?.accountId;
  const clientId = details.params['client_id'];
  if (!accountId || typeof clientId !== 'string') throw new HttpError(400, 'This sign-in request is not ready for consent');

  const found = details.grantId ? await provider.Grant.find(details.grantId) : undefined;
  // Never extend a grant that belongs to another account or app.
  const existing = found && found.accountId === accountId && found.clientId === clientId ? found : undefined;
  const grant = existing ?? new provider.Grant({ accountId, clientId });
  const promptDetails = details.prompt.details;
  const missingScope = stringList(promptDetails['missingOIDCScope']);
  if (missingScope.length > 0) grant.addOIDCScope(missingScope.join(' '));
  const missingClaims = stringList(promptDetails['missingOIDCClaims']);
  if (missingClaims.length > 0) grant.addOIDCClaims(missingClaims);
  const resourceScopes = promptDetails['missingResourceScopes'];
  if (resourceScopes && typeof resourceScopes === 'object') {
    for (const [indicator, scopes] of Object.entries(resourceScopes as Record<string, unknown>)) {
      const list = stringList(scopes);
      if (list.length > 0) grant.addResourceScope(indicator, list.join(' '));
    }
  }
  const grantId = await grant.save();
  await provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true });
}

/**
 * Handle a request under /oidc/interaction/. `subPath` is the part after that prefix,
 * e.g. `<uid>`, `<uid>/login`, `<uid>/passkey`, or `<uid>/passkey/options`.
 */
export interface QuantIdInteractionOptions {
  selectAccount?: boolean;
  recovery?: boolean;
}

async function finishLogin(
  provider: Provider,
  deps: QuantIdInteractionDeps,
  req: IncomingMessage,
  res: ServerResponse,
  details: InteractionDetails,
  account: QuantIdAccount,
  method: QuantIdLoginEvent['method'],
  amr: string[],
  authenticatedAt?: number,
): Promise<void> {
  // Picking a remembered account is not a new authentication, so its timestamp stays.
  if (method !== 'chooser') rememberLogin(req, res, deps, account);
  if (deps.onLoginSuccess) {
    try {
      await deps.onLoginSuccess({ account, method, req, res });
    } catch (error) {
      console.error('[quant-id] login hook failed', error instanceof Error ? error.name : 'unknown');
    }
  }
  if (details.session?.accountId && details.session.accountId !== account.id) {
    await deps.releaseProviderSession?.(provider, req, res, details.uid);
  }
  await provider.interactionFinished(
    req,
    res,
    { login: { accountId: account.id, amr, ...(authenticatedAt ? { ts: Math.floor(authenticatedAt / 1000) } : {}) } },
    { mergeWithLastSubmission: false },
  );
}

export async function handleInteractionRequest(
  provider: Provider,
  deps: QuantIdInteractionDeps,
  req: IncomingMessage,
  res: ServerResponse,
  subPath: string,
  options: QuantIdInteractionOptions = {},
): Promise<void> {
  const parts = subPath.split('/');
  const [uid, action, subAction, extra] = parts;
  const method = (req.method ?? 'GET').toUpperCase();
  const isPasskeyOptions = action === 'passkey' && subAction === 'options' && extra === undefined;
  let details: InteractionDetails | null = null;
  try {
    if (!uid || !UID_PATTERN.test(uid) || extra !== undefined) throw new HttpError(404, 'Not found');
    const isGet = action === undefined && subAction === undefined && (method === 'GET' || method === 'HEAD');
    const isSinglePostAction =
      subAction === undefined &&
      (action === 'login' ||
        action === 'totp' ||
        action === 'choose' ||
        action === 'confirm' ||
        action === 'switch' ||
        action === 'abort' ||
        action === 'passkey');
    const isPost = method === 'POST' && (isSinglePostAction || isPasskeyOptions);
    if (!isGet && !isPost) {
      const validRoute = action === undefined || (subAction === undefined && isPostAction(action)) || isPasskeyOptions;
      throw new HttpError(validRoute ? 405 : 404, 'Not allowed');
    }

    details = await provider.interactionDetails(req, res);
    if (details.uid !== uid) throw new HttpError(400, 'This sign-in request does not match your browser session');
    const clientName = deps.clientName(String(details.params['client_id'] ?? ''));
    const passkeyEnabled = Boolean(deps.accounts.createPasskeyLoginOptions && deps.accounts.verifyPasskeyLogin);

    const createAccountUrl = signupUrl(deps, provider.issuer, uid);

    if (isGet) {
      if (details.prompt.name === 'login') {
        if (!options.selectAccount && getPendingTotp(deps, uid)) return totpChallengePage(res, details, clientName);
        const remembered = readRemembered(req, deps);
        if (remembered.length > 0 && deps.accountsCookieSecret) {
          const prompts = String(details.params['prompt'] ?? '')
            .split(' ')
            .filter(Boolean);
          const freshAuth = requiresFreshAuthentication(details);
          const autoContinue =
            method === 'GET'
              ? shouldSkipSingleAccountChooser({
                  remembered,
                  nowMs: nowMs(deps),
                  selectAccount: Boolean(options.selectAccount) || prompts.includes('select_account'),
                  promptLogin: freshAuth.required,
                  hasMaxAge: freshAuth.hasMaxAge,
                })
              : null;
          const autoAccount = autoContinue ? deps.accounts.findAccount(autoContinue.sub) : null;
          if (autoContinue && autoAccount) {
            appendSetCookie(res, writeAccountsCookie(remembered, deps.accountsCookieSecret));
            const totpStatus = readTotpStatus(deps, autoAccount.id);
            if (totpStatus === 'enabled') {
              pendingMap(deps).set(uid, {
                accountId: autoAccount.id,
                expiresAt: nowMs(deps) + PENDING_TOTP_TTL_MS,
                failures: 0,
              });
              return totpChallengePage(res, details, clientName);
            }
            if (totpStatus === 'disabled') {
              pendingMap(deps).delete(uid);
              await finishLogin(provider, deps, req, res, details, autoAccount, 'chooser', ['pwd'], autoContinue.lastUsedAt);
              return;
            }
            // Fail closed: inability to read MFA status never auto-continues; fall back to chooser.
          }
          pendingMap(deps).delete(uid);
          // Keep the QuantMail account listed even after another account signs in there.
          appendSetCookie(res, writeAccountsCookie(remembered, deps.accountsCookieSecret));
          return sendChooserResponse(req, res, clientName, remembered, details, createAccountUrl, deps.mailDomain);
        }
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl);
      }
      if (details.prompt.name === 'consent') {
        const accountId = details.session?.accountId;
        const clientId = String(details.params['client_id'] ?? '');
        return consentPage(
          res,
          details,
          clientName,
          accountId ? deps.accounts.findAccount(accountId) : null,
          (resource) => deps.resourceScopes?.(clientId, resource) ?? [],
          deps.mailDomain,
        );
      }
      throw new HttpError(400, 'Unsupported sign-in step');
    }

    assertSameOrigin(req, provider.issuer);
    const issuerOrigin = new URL(provider.issuer).origin;

    if (isPasskeyOptions) {
      if (details.prompt.name !== 'login') {
        return sendJsonResponse(res, 400, { error: 'This sign-in request is not waiting for passkey verification' });
      }
      if (!deps.accounts.createPasskeyLoginOptions) {
        return sendJsonResponse(res, 503, { error: 'Passkeys are not enabled on this server' });
      }
      const opts = await deps.accounts.createPasskeyLoginOptions(req, issuerOrigin);
      if (!opts.ok) {
        const headers =
          opts.retryAfterSeconds !== undefined
            ? { 'Retry-After': String(Math.max(1, Math.ceil(opts.retryAfterSeconds))) }
            : undefined;
        return sendJsonResponse(res, opts.status, { error: opts.message }, headers);
      }
      return sendJsonResponse(res, 200, { challengeId: opts.challengeId, publicKey: opts.publicKey });
    }

    const form = await readForm(req);

    if (action === 'abort') {
      // Cancel ends this request only; the account stays signed in.
      pendingMap(deps).delete(uid);
      await provider.interactionFinished(
        req,
        res,
        { error: 'access_denied', error_description: 'End-User aborted interaction' },
        { mergeWithLastSubmission: false },
      );
      return;
    }

    if (action === 'passkey') {
      if (details.prompt.name !== 'login') throw new HttpError(400, 'This sign-in request is not waiting for passkey verification');
      if (!deps.accounts.verifyPasskeyLogin) {
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 503, 'Passkeys are not enabled on this server');
      }
      const challengeId = form.get('challengeId')?.trim() ?? '';
      const credentialRaw = form.get('credentialJson') ?? '';
      let credential: unknown;
      try {
        credential = credentialRaw ? JSON.parse(credentialRaw) : null;
      } catch {
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 400, "We couldn't verify that passkey submission");
      }
      if (!challengeId || !credential || typeof credential !== 'object') {
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 400, "We couldn't verify that passkey submission");
      }
      const verified = await deps.accounts.verifyPasskeyLogin(req, challengeId, credential, issuerOrigin);
      if (!verified.ok) {
        if (verified.retryAfterSeconds !== undefined) {
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil(verified.retryAfterSeconds))));
        }
        return loginPage(
          res,
          details,
          clientName,
          passkeyEnabled,
          createAccountUrl,
          verified.status === 429 ? 429 : 401,
          verified.message,
        );
      }
      // Passkeys are phishing-resistant MFA, so this path bypasses the TOTP gate.
      pendingMap(deps).delete(uid);
      await finishLogin(provider, deps, req, res, details, verified.account, 'passkey', ['hwk']);
      return;
    }

    if (action === 'login') {
      if (details.prompt.name !== 'login') throw new HttpError(400, 'This sign-in request is not waiting for a password');
      const identifier = form.get('identifier')?.trim() ?? '';
      const password = form.get('password') ?? '';
      if (!identifier || !password) return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 400, 'Enter your email/handle and password');
      // Throttle before scrypt. The account key is the resolved user id, so the email and the
      // handle of one account share a budget; unknown identifiers are keyed by their text.
      const accountKey = deps.accounts.accountIdFor(identifier) ?? `unknown:${identifier.toLowerCase()}`;
      const retryAfter = deps.throttle.check(clientIp(req, deps.trustProxy), accountKey);
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 429, 'Too many sign-in attempts. Wait a few minutes and try again.');
      }
      const account = await deps.accounts.authenticate(identifier, password);
      if (!account) return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 401, 'Invalid email/handle or password');
      const totpStatus = readTotpStatus(deps, account.id);
      if (totpStatus === 'unavailable') {
        pendingMap(deps).delete(uid);
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 503, TOTP_UNAVAILABLE_MESSAGE, identifier);
      }
      if (totpStatus === 'enabled') {
        // Do not finish the interaction until the second factor succeeds.
        pendingMap(deps).set(uid, {
          accountId: account.id,
          expiresAt: nowMs(deps) + PENDING_TOTP_TTL_MS,
          failures: 0,
        });
        return totpChallengePage(res, details, clientName);
      }
      pendingMap(deps).delete(uid);
      await finishLogin(provider, deps, req, res, details, account, 'password', ['pwd']);
      return;
    }

    if (action === 'totp') {
      if (details.prompt.name !== 'login') throw new HttpError(400, 'This sign-in request is not waiting for two-factor verification');
      const map = pendingMap(deps);
      const pending = getPendingTotp(deps, uid);
      if (!pending) {
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 401, 'Your verification session expired. Sign in again.');
      }
      if (pending.failures >= MAX_TOTP_FAILURES) {
        map.delete(uid);
        res.setHeader('Retry-After', '60');
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 429, 'Too many verification attempts. Wait a minute and sign in again.');
      }
      const account = deps.accounts.findAccount(pending.accountId);
      if (!account) {
        map.delete(uid);
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 401, 'Your verification session expired. Sign in again.');
      }
      const mode = (form.get('mode') ?? '').trim().toLowerCase();
      const recoveryInput = (form.get('recovery') ?? '').trim();
      const codeInput = (form.get('code') ?? '').trim();
      const useRecovery = mode === 'recovery' || recoveryInput.length > 0;
      let verified = false;
      try {
        if (deps.totp && !deps.totp.isEnabled(pending.accountId)) {
          map.delete(uid);
          return finishLogin(provider, deps, req, res, details, account, 'password', ['pwd']);
        }
        if (deps.totp) {
          verified = useRecovery
            ? deps.totp.verifyRecoveryCode(pending.accountId, recoveryInput || codeInput)
            : deps.totp.verifyCode(pending.accountId, codeInput);
        }
      } catch {
        verified = false;
      }
      if (!verified) {
        pending.failures += 1;
        if (pending.failures >= MAX_TOTP_FAILURES) {
          map.delete(uid);
          res.setHeader('Retry-After', '60');
          return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 429, 'Too many verification attempts. Wait a minute and sign in again.');
        }
        return totpChallengePage(
          res,
          details,
          clientName,
          401,
          useRecovery ? "That recovery code wasn't valid. Try again." : "That code wasn't valid. Try again.",
        );
      }
      map.delete(uid);
      await finishLogin(
        provider,
        deps,
        req,
        res,
        details,
        account,
        useRecovery ? 'recovery_code' : 'totp',
        ['pwd', 'otp'],
      );
      return;
    }

    if (action === 'choose') {
      if (details.prompt.name !== 'login') throw new HttpError(400, 'This sign-in request is not waiting for an account choice');
      const formUid = (form.get('uid') ?? '').trim();
      if (formUid !== uid) throw new HttpError(400, 'This sign-in request does not match your browser session');
      const secret = deps.accountsCookieSecret;
      const remembered = readRemembered(req, deps);
      const intent = (form.get('intent') ?? '').trim();
      const choice = (form.get('account') ?? '').trim();
      pendingMap(deps).delete(uid);
      if (intent === 'remove') {
        if (secret && choice) {
          const updated = removeRememberedAccount(remembered, choice);
          appendSetCookie(res, writeAccountsCookie(updated, secret));
          // Also sign it out here, or the SSO cookie would list it again.
          deps.signOutBrowserAccount?.(req, res, choice);
          return sendChooserResponse(req, res, clientName, updated, details, createAccountUrl, deps.mailDomain);
        }
        return sendChooserResponse(req, res, clientName, remembered, details, createAccountUrl, deps.mailDomain);
      }
      if (!choice) return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 400, 'Choose an account to continue');
      if (choice === '__other__') {
        return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 200, undefined, '');
      }
      const entry = remembered.find((item) => item.sub === choice);
      const account = deps.accounts.findAccount(choice);
      // An app that asks for a fresh authentication gets the password step, not a one-click pick.
      const freshRequired = requiresFreshAuthentication(details).required;
      if (entry && entry.active && account && !freshRequired) {
        const totpStatus = readTotpStatus(deps, account.id);
        if (totpStatus === 'unavailable') {
          throw new HttpError(503, TOTP_UNAVAILABLE_MESSAGE);
        }
        if (totpStatus === 'enabled') {
          pendingMap(deps).set(uid, {
            accountId: account.id,
            expiresAt: nowMs(deps) + PENDING_TOTP_TTL_MS,
            failures: 0,
          });
          return totpChallengePage(res, details, clientName);
        }
        await finishLogin(provider, deps, req, res, details, account, 'chooser', ['pwd'], entry.lastUsedAt);
        return;
      }
      const prefill = entry ? canonicalQuantMailAddress(entry, deps.mailDomain) : '';
      return loginPage(res, details, clientName, passkeyEnabled, createAccountUrl, 200, undefined, prefill);
    }

    if (details.prompt.name !== 'consent') throw new HttpError(400, 'This sign-in request is not waiting for consent');
    if (action === 'switch') return switchAccount(res, details);
    await confirmConsent(provider, req, res, details);
  } catch (error) {
    if (res.headersSent) {
      console.error('[quant-id] interaction failed after the response started', error);
      res.destroy();
      return;
    }
    if (isPasskeyOptions) {
      if (error instanceof HttpError) {
        return sendJsonResponse(res, error.status, { error: error.message });
      }
      if (error instanceof Error && error.name === 'SessionNotFound') {
        return sendJsonResponse(res, 400, { error: 'This sign-in request expired. Reload the page and try again.' });
      }
      console.error('[quant-id] passkey options failed', error);
      return sendJsonResponse(res, 500, { error: 'Something went wrong starting passkey sign-in.' });
    }
    if (error instanceof HttpError) {
      sendPage(res, error.status, 'Sign-in problem', `<p class="error">${escapeHtml(error.message)}</p>`, details);
      return;
    }
    if (error instanceof Error && error.name === 'SessionNotFound') {
      sendPage(res, 400, 'Sign-in expired', '<p class="error">This sign-in request expired. Go back to the app and start again.</p>', null);
      return;
    }
    console.error('[quant-id] interaction failed', error);
    sendPage(res, 500, 'Sign-in problem', '<p class="error">Something went wrong. Try again.</p>', null);
  }
}

function isPostAction(action: string): boolean {
  return (
    action === 'login' ||
    action === 'totp' ||
    action === 'choose' ||
    action === 'confirm' ||
    action === 'abort' ||
    action === 'passkey'
  );
}
