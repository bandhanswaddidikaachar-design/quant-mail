/**
 * Quant ID login and consent pages, mounted at /oidc/interaction/:uid,
 * plus the external CSP-clean passkey browser script at /oidc/passkey.js.
 *
 * GET  /oidc/passkey.js                            serves WebAuthn ceremony script (script-src 'self')
 * GET  /oidc/interaction/:uid                      renders the Obsidian Dark login or consent page
 * POST /oidc/interaction/:uid/login                checks the QuantMail password
 * POST /oidc/interaction/:uid/passkey/options      issues WebAuthn passkey request options (JSON)
 * POST /oidc/interaction/:uid/passkey              verifies WebAuthn passkey assertion and finishes login
 * POST /oidc/interaction/:uid/confirm              records consent in a Grant
 * POST /oidc/interaction/:uid/abort                ends the request with access_denied
 *
 * POSTs must be at most 16 KiB and come from the issuer's own origin.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type Provider from 'oidc-provider';
import type { InteractionDetails } from 'oidc-provider';

import type { QuantIdAccountPort } from './config.js';
import { QUANT_ID_MOUNT } from './config.js';
import { clientIp, type LoginThrottle } from './rate-limit.js';

const MAX_BODY_BYTES = 16 * 1024;
const UID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:$/;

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

export interface QuantIdInteractionDeps {
  accounts: QuantIdAccountPort;
  throttle: LoginThrottle;
  trustProxy: boolean;
  /** Display name for a client_id. */
  clientName(clientId: string): string;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const escapeHtml = (value: unknown): string =>
  String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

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

const QUANTID_SHIELD_SVG = `<svg class="qid-shield" width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true">
<path d="M14 2.5L23.5 6.4V13.4C23.5 19.3 19.5 24.3 14 25.8C8.5 24.3 4.5 19.3 4.5 13.4V6.4L14 2.5Z" fill="#172554" stroke="#3B82F6" stroke-width="1.5"/>
<path d="M10.2 14.2L12.9 16.9L18.1 11.4" stroke="#60A5FA" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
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
.qid-brand-name{font-size:15px;font-weight:600;letter-spacing:-0.01em;color:#F3F4F6}
.qid-brand-sub{font-size:11.5px;color:#9CA3AF}
.qid-client-badge{
  display:inline-flex;align-items:center;gap:6px;
  max-width:190px;padding:5px 10px;border-radius:999px;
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
  width:100%;min-height:44px;padding:10px 12px;
  border-radius:10px;border:1px solid #232836;background:#0F131B;
  color:#F9FAFB;font-size:16px;line-height:1.35;
  transition:border-color .15s ease,box-shadow .15s ease;
}
input:not([type="hidden"])::placeholder{color:#6B7280}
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
.qid-btn-primary{background:#3B82F6;color:#FFFFFF}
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
  font-size:12px;color:#6B7280;text-transform:uppercase;letter-spacing:.04em;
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
.qid-footer{margin-top:16px;text-align:center;font-size:12px;color:#6B7280}
@media (max-width:460px){
  .qid-card{padding:22px 18px 20px;border-radius:14px}
  .qid-header{flex-wrap:wrap}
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
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0B0D12">
<title>${escapeHtml(title)} - Quant ID</title>
<style>${INTERACTION_CSS}</style>
${passkeyScript}
</head>
<body>
<main class="qid-shell">
<section class="qid-card">
<header class="qid-header">
<div class="qid-brand">
${QUANTID_SHIELD_SVG}
<div class="qid-brand-text">
<span class="qid-brand-name">Quant ID</span>
<span class="qid-brand-sub">Single Sign-On</span>
</div>
</div>
${badge}
</header>
<h1>${escapeHtml(title)}</h1>
${body}
</section>
<p class="qid-footer">Protected by Quant ID &middot; End-to-end session security</p>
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
    `default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'unsafe-inline'; form-action ${formActionSources(details)}; frame-ancestors 'none'; base-uri 'none'`,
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

function loginPage(
  res: ServerResponse,
  details: InteractionDetails,
  clientName: string,
  passkeyEnabled: boolean,
  status = 200,
  error?: string,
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
  const body = `<p class="qid-lead">Sign in with your QuantMail account to continue to <strong>${escapeHtml(clientName)}</strong>.</p>
${errorBox}
${passkeySection}
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/login" data-quantid="login-form">
<div class="qid-field">
<label for="identifier">Email or handle</label>
<input id="identifier" name="identifier" autocomplete="${passkeyEnabled ? 'username webauthn' : 'username'}" placeholder="you@quantmail.in" required autofocus>
</div>
<div class="qid-field">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" placeholder="Enter your password" required>
</div>
<button type="submit" class="qid-btn qid-btn-primary">Sign in</button>
</form>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/abort" data-quantid="abort-form"><button type="submit" class="qid-btn qid-btn-ghost">Cancel</button></form>`;
  sendPage(res, status, 'Sign in', body, details, {
    clientName,
    includePasskeyScript: passkeyEnabled,
  });
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function consentPage(res: ServerResponse, details: InteractionDetails, clientName: string): void {
  const promptDetails = details.prompt.details;
  const items = [...stringList(promptDetails['missingOIDCScope']), ...stringList(promptDetails['missingOIDCClaims'])];
  const resourceScopes = promptDetails['missingResourceScopes'];
  if (resourceScopes && typeof resourceScopes === 'object') {
    for (const [indicator, scopes] of Object.entries(resourceScopes as Record<string, unknown>)) {
      for (const scope of stringList(scopes)) items.push(`${scope} (${indicator})`);
    }
  }
  const uidEscaped = escapeHtml(details.uid);
  const list = items.length > 0 ? `<ul class="qid-scopes">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '';
  const body = `<p class="qid-lead"><strong>${escapeHtml(clientName)}</strong> is asking for access to your QuantMail account.</p>
${list}
<div class="qid-actions">
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/confirm" data-quantid="consent-form">
<button type="submit" class="qid-btn qid-btn-primary" autofocus>Allow</button>
</form>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${uidEscaped}/abort" data-quantid="abort-form">
<button type="submit" class="qid-btn qid-btn-ghost">Deny</button>
</form>
</div>`;
  sendPage(res, 200, 'Allow access', body, details, { clientName });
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

  const existing = details.grantId ? await provider.Grant.find(details.grantId) : undefined;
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
export async function handleInteractionRequest(
  provider: Provider,
  deps: QuantIdInteractionDeps,
  req: IncomingMessage,
  res: ServerResponse,
  subPath: string,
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
      subAction === undefined && (action === 'login' || action === 'confirm' || action === 'abort' || action === 'passkey');
    const isPost = method === 'POST' && (isSinglePostAction || isPasskeyOptions);
    if (!isGet && !isPost) {
      const validRoute = action === undefined || (subAction === undefined && isPostAction(action)) || isPasskeyOptions;
      throw new HttpError(validRoute ? 405 : 404, 'Not allowed');
    }

    details = await provider.interactionDetails(req, res);
    if (details.uid !== uid) throw new HttpError(400, 'This sign-in request does not match your browser session');
    const clientName = deps.clientName(String(details.params['client_id'] ?? ''));
    const passkeyEnabled = Boolean(deps.accounts.createPasskeyLoginOptions && deps.accounts.verifyPasskeyLogin);

    if (isGet) {
      if (details.prompt.name === 'login') return loginPage(res, details, clientName, passkeyEnabled);
      if (details.prompt.name === 'consent') return consentPage(res, details, clientName);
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
      const options = await deps.accounts.createPasskeyLoginOptions(req, issuerOrigin);
      if (!options.ok) {
        const headers =
          options.retryAfterSeconds !== undefined
            ? { 'Retry-After': String(Math.max(1, Math.ceil(options.retryAfterSeconds))) }
            : undefined;
        return sendJsonResponse(res, options.status, { error: options.message }, headers);
      }
      return sendJsonResponse(res, 200, { challengeId: options.challengeId, publicKey: options.publicKey });
    }

    const form = await readForm(req);

    if (action === 'abort') {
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
        return loginPage(res, details, clientName, passkeyEnabled, 503, 'Passkeys are not enabled on this server');
      }
      const challengeId = form.get('challengeId')?.trim() ?? '';
      const credentialRaw = form.get('credentialJson') ?? '';
      let credential: unknown;
      try {
        credential = credentialRaw ? JSON.parse(credentialRaw) : null;
      } catch {
        return loginPage(res, details, clientName, passkeyEnabled, 400, "We couldn't verify that passkey submission");
      }
      if (!challengeId || !credential || typeof credential !== 'object') {
        return loginPage(res, details, clientName, passkeyEnabled, 400, "We couldn't verify that passkey submission");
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
          verified.status === 429 ? 429 : 401,
          verified.message,
        );
      }
      await provider.interactionFinished(
        req,
        res,
        { login: { accountId: verified.account.id } },
        { mergeWithLastSubmission: false },
      );
      return;
    }

    if (action === 'login') {
      if (details.prompt.name !== 'login') throw new HttpError(400, 'This sign-in request is not waiting for a password');
      const identifier = form.get('identifier')?.trim() ?? '';
      const password = form.get('password') ?? '';
      if (!identifier || !password) return loginPage(res, details, clientName, passkeyEnabled, 400, 'Enter your email/handle and password');
      // Throttle before scrypt. The account key is the resolved user id, so the email and the
      // handle of one account share a budget; unknown identifiers are keyed by their text.
      const accountKey = deps.accounts.accountIdFor(identifier) ?? `unknown:${identifier.toLowerCase()}`;
      const retryAfter = deps.throttle.check(clientIp(req, deps.trustProxy), accountKey);
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        return loginPage(res, details, clientName, passkeyEnabled, 429, 'Too many sign-in attempts. Wait a few minutes and try again.');
      }
      const account = await deps.accounts.authenticate(identifier, password);
      if (!account) return loginPage(res, details, clientName, passkeyEnabled, 401, 'Invalid email/handle or password');
      await provider.interactionFinished(req, res, { login: { accountId: account.id } }, { mergeWithLastSubmission: false });
      return;
    }

    if (details.prompt.name !== 'consent') throw new HttpError(400, 'This sign-in request is not waiting for consent');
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
  return action === 'login' || action === 'confirm' || action === 'abort' || action === 'passkey';
}
