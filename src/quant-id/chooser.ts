/**
 * QuantID account chooser: a signed multi-account cookie plus a Google-style
 * "Choose an account" page rendered as CSP-clean server HTML (inline CSS, no scripts).
 *
 * Cookie format: `__Host-qid_accounts=<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`
 * with `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` and no Domain attribute.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const QID_ACCOUNTS_COOKIE = '__Host-qid_accounts';
/**
 * Accounts signed out in this browser. Set on the parent domain, because signing out happens on
 * the QuantMail host, which cannot touch the Quant ID host's own cookies.
 */
export const QID_SIGNED_OUT_COOKIE = 'qid_out';

const DEFAULT_MAX_AGE_SECONDS = 2_592_000;
const MAX_ACCOUNTS = 10;
const MAX_COOKIE_VALUE_LENGTH = 8192;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const CANONICAL_HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i;

/**
 * Window during which a fresh single-account login skips the redundant
 * one-account "Choose an account" interstitial unless explicitly requested.
 */
export const FRESH_LOGIN_SKIP_CHOOSER_WINDOW_MS = 5 * 60 * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 60 * 1000;

export interface RememberedAccount {
  sub: string;
  email: string;
  name: string;
  handle?: string;
  avatarRev?: number;
  active: boolean;
  lastUsedAt?: number;
}

const escapeHtml = (value: unknown): string =>
  String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function isValidAccountEntry(value: unknown): value is RememberedAccount {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry['sub'] !== 'string' || entry['sub'].length === 0 || entry['sub'].length > 128) return false;
  if (typeof entry['email'] !== 'string' || entry['email'].length === 0 || entry['email'].length > 320) return false;
  if (typeof entry['name'] !== 'string' || entry['name'].length > 200) return false;
  if (entry['handle'] !== undefined && (typeof entry['handle'] !== 'string' || entry['handle'].length > 128)) return false;
  if (entry['avatarRev'] !== undefined && (typeof entry['avatarRev'] !== 'number' || !Number.isFinite(entry['avatarRev']))) return false;
  if (typeof entry['active'] !== 'boolean') return false;
  if (entry['lastUsedAt'] !== undefined && (typeof entry['lastUsedAt'] !== 'number' || !Number.isFinite(entry['lastUsedAt']))) return false;
  return true;
}

function sanitizeAccount(account: RememberedAccount): RememberedAccount {
  const clean: RememberedAccount = {
    sub: String(account.sub),
    email: String(account.email),
    name: String(account.name),
    active: Boolean(account.active),
  };
  if (typeof account.handle === 'string') clean.handle = account.handle;
  if (typeof account.avatarRev === 'number' && Number.isFinite(account.avatarRev)) clean.avatarRev = account.avatarRev;
  if (typeof account.lastUsedAt === 'number' && Number.isFinite(account.lastUsedAt)) clean.lastUsedAt = account.lastUsedAt;
  return clean;
}

function signPayload(payloadPart: string, signingSecret: string): Buffer {
  return createHmac('sha256', signingSecret).update(payloadPart, 'utf8').digest();
}

function readCookieValue(cookieHeader: string, name: string): string | null {
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() !== name) continue;
    return trimmed.slice(eq + 1).trim();
  }
  return null;
}

export function readAccountsCookie(cookieHeader: string | undefined, signingSecret: string): RememberedAccount[] {
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0 || typeof signingSecret !== 'string' || !signingSecret) {
    return [];
  }
  const value = readCookieValue(cookieHeader, QID_ACCOUNTS_COOKIE);
  if (!value || value.length > MAX_COOKIE_VALUE_LENGTH) return [];
  const parts = value.split('.');
  if (parts.length !== 2) return [];
  const [payloadPart, signaturePart] = parts;
  if (!payloadPart || !signaturePart) return [];
  if (!BASE64URL_PATTERN.test(payloadPart) || !BASE64URL_PATTERN.test(signaturePart)) return [];

  let provided: Buffer;
  try {
    provided = Buffer.from(signaturePart, 'base64url');
  } catch {
    return [];
  }
  const expected = signPayload(payloadPart, signingSecret);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return [];

  try {
    const parsed: unknown = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed)) return [];
    if (parsed.length > MAX_ACCOUNTS) {
      // A signed cookie with more than the cap is malformed by our writer's rules.
      return [];
    }
    const accounts: RememberedAccount[] = [];
    for (const entry of parsed) {
      if (!isValidAccountEntry(entry)) return [];
      accounts.push(sanitizeAccount(entry));
    }
    return accounts.slice(0, MAX_ACCOUNTS);
  } catch {
    return [];
  }
}

export function writeAccountsCookie(
  accounts: RememberedAccount[],
  signingSecret: string,
  options: { maxAgeSeconds?: number } = {},
): string {
  const list = (Array.isArray(accounts) ? accounts : [])
    .filter((account) => isValidAccountEntry(account))
    .slice(0, MAX_ACCOUNTS)
    .map(sanitizeAccount);
  const payloadPart = Buffer.from(JSON.stringify(list), 'utf8').toString('base64url');
  const signaturePart = signPayload(payloadPart, signingSecret).toString('base64url');
  const requestedMaxAge = options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  const maxAge = Number.isFinite(requestedMaxAge) ? Math.max(0, Math.floor(requestedMaxAge)) : DEFAULT_MAX_AGE_SECONDS;
  return `${QID_ACCOUNTS_COOKIE}=${payloadPart}.${signaturePart}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function readSignedOutCookie(cookieHeader: string | undefined, signingSecret: string): string[] {
  if (!cookieHeader || !signingSecret) return [];
  const [payloadPart, signaturePart, extra] = (readCookieValue(cookieHeader, QID_SIGNED_OUT_COOKIE) ?? '').split('.');
  if (!payloadPart || !signaturePart || extra !== undefined || payloadPart.length > MAX_COOKIE_VALUE_LENGTH) return [];
  const provided = Buffer.from(signaturePart, 'base64url');
  const expected = signPayload(`signed-out:${payloadPart}`, signingSecret);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return [];
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string').slice(0, MAX_ACCOUNTS) : [];
  } catch {
    return [];
  }
}

export function writeSignedOutCookie(accountIds: readonly string[], signingSecret: string, domain?: string): string {
  const list = accountIds.slice(0, MAX_ACCOUNTS);
  const payloadPart = Buffer.from(JSON.stringify(list), 'utf8').toString('base64url');
  const value = list.length > 0 ? `${payloadPart}.${signPayload(`signed-out:${payloadPart}`, signingSecret).toString('base64url')}` : '';
  const maxAge = list.length > 0 ? DEFAULT_MAX_AGE_SECONDS : 0;
  return `${QID_SIGNED_OUT_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}${domain ? `; Domain=${domain}` : ''}`;
}

export function upsertRememberedAccount(
  accounts: RememberedAccount[],
  account: Omit<RememberedAccount, 'active' | 'lastUsedAt'>,
  active = true,
): RememberedAccount[] {
  const existing = accounts.find((entry) => entry.sub === account.sub);
  const handle = account.handle ?? existing?.handle;
  const avatarRev = account.avatarRev ?? existing?.avatarRev;
  const updated: RememberedAccount = {
    sub: account.sub,
    email: account.email,
    name: account.name,
    ...(handle !== undefined ? { handle } : {}),
    ...(avatarRev !== undefined ? { avatarRev } : {}),
    active,
    lastUsedAt: Date.now(),
  };
  const rest = accounts.filter((entry) => entry.sub !== account.sub);
  return [updated, ...rest].slice(0, MAX_ACCOUNTS);
}

export function markAccountSignedOut(accounts: RememberedAccount[], sub: string): RememberedAccount[] {
  return accounts.map((account) => (account.sub === sub ? { ...account, active: false } : account));
}

export function removeRememberedAccount(accounts: RememberedAccount[], sub: string): RememberedAccount[] {
  return accounts.filter((account) => account.sub !== sub);
}

/**
 * Format the canonical QuantMail address (`handle@<mailDomain>`) for display instead of
 * exposing the external signup/recovery email whenever a valid QuantMail handle is present.
 */
export function canonicalQuantMailAddress(
  account: { email: string; handle?: string },
  mailDomain = 'quantmail.in',
): string {
  const handle = typeof account.handle === 'string' ? account.handle.trim().replace(/^@/, '') : '';
  const domain = mailDomain.trim().toLowerCase() || 'quantmail.in';
  if (handle && CANONICAL_HANDLE_PATTERN.test(handle)) {
    return `${handle.toLowerCase()}@${domain}`;
  }
  return account.email;
}

/**
 * Returns the single active, just-signed-in account when the redundant one-account chooser
 * should be skipped; returns null whenever multi-account selection, explicit switch/prompt,
 * fresh re-authentication, signed-out state, or a stale session requires showing the chooser.
 */
export function shouldSkipSingleAccountChooser(input: {
  remembered: readonly RememberedAccount[];
  nowMs: number;
  selectAccount: boolean;
  promptLogin: boolean;
  hasMaxAge: boolean;
  windowMs?: number;
}): RememberedAccount | null {
  if (input.selectAccount || input.promptLogin || input.hasMaxAge) return null;
  if (input.remembered.length !== 1) return null;
  const only = input.remembered[0];
  if (!only || !only.active) return null;
  const lastUsedAt = only.lastUsedAt;
  if (typeof lastUsedAt !== 'number' || !Number.isFinite(lastUsedAt)) return null;
  const windowMs = input.windowMs ?? FRESH_LOGIN_SKIP_CHOOSER_WINDOW_MS;
  const ageMs = input.nowMs - lastUsedAt;
  if (ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > windowMs) return null;
  return only;
}

const QUANTID_MARK_SVG = `<svg class="qid-mark" width="48" height="48" viewBox="0 0 512 512" fill="none" aria-hidden="true">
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

const CHOOSER_CSS = `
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
.qid-chooser{width:100%;max-width:880px;min-width:0}
.qid-card{
  display:grid;
  grid-template-columns:minmax(0,0.92fr) minmax(0,1.08fr);
  background:#141821;
  border:1px solid #232836;
  border-radius:18px;
  overflow:hidden;
  box-shadow:0 24px 64px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.03) inset;
}
.qid-left{
  padding:36px 32px 32px;
  border-right:1px solid #232836;
  background:linear-gradient(180deg,rgba(47,111,235,.08),rgba(11,13,18,0) 60%);
  min-width:0;
}
.qid-brand{display:flex;align-items:center;gap:12px;margin-bottom:28px}
.qid-mark{flex-shrink:0;border-radius:12px}
.qid-brand-name{font-size:19px;font-weight:700;letter-spacing:-0.02em;color:#F9FAFB}
.qid-left h1{margin:0 0 10px;font-size:28px;line-height:1.2;font-weight:650;letter-spacing:-0.025em;color:#F9FAFB}
.qid-lead{margin:0 0 16px;font-size:15px;line-height:1.5;color:#C4CBD6;overflow-wrap:anywhere}
.qid-lead strong{color:#F3F4F6;font-weight:600}
.qid-note{margin:0;font-size:13px;line-height:1.55;color:#9CA3AF}
.qid-right{padding:24px 20px;min-width:0;display:flex;flex-direction:column;gap:10px}
.acct-row{
  display:flex;align-items:stretch;gap:6px;
  border:1px solid #232836;border-radius:12px;background:#0F131B;
  transition:border-color .15s ease,background-color .15s ease;
}
.acct-row:hover{border-color:#33415C;background:#121826}
.acct-form{flex:1;min-width:0;margin:0}
.acct-btn{
  width:100%;min-height:56px;height:100%;padding:10px 14px;
  display:flex;align-items:center;gap:12px;
  border:0;border-radius:11px;background:transparent;
  color:#F3F4F6;font-family:inherit;font-size:15px;text-align:left;cursor:pointer;
}
.acct-btn:hover{background:rgba(59,130,246,.08)}
.acct-btn:focus-visible{outline:2px solid #60A5FA;outline-offset:2px}
.acct-avatar{
  flex-shrink:0;width:40px;height:40px;border-radius:50%;
  display:inline-flex;align-items:center;justify-content:center;
  background:linear-gradient(135deg,#7C5CFF,#4F8BFF 55%,#22D3EE);
  color:#0B0D12;font-size:14px;font-weight:700;letter-spacing:.02em;
  object-fit:cover;
}
.acct-meta{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.acct-name{font-size:15px;font-weight:600;color:#F9FAFB;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.acct-email{font-size:13px;color:#9CA3AF;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.acct-badge{
  flex-shrink:0;display:inline-flex;align-items:center;
  padding:4px 9px;border-radius:999px;font-size:11.5px;font-weight:600;
  border:1px solid transparent;white-space:nowrap;
}
.acct-badge-active{background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.35);color:#86EFAC}
.acct-badge-out{background:#1B202C;border-color:#2A3142;color:#CBD5E1}
.acct-remove-form{display:flex;align-items:stretch;margin:0;border-left:1px solid #232836}
.acct-remove{
  min-width:44px;min-height:44px;align-self:stretch;padding:0 12px;
  display:inline-flex;align-items:center;justify-content:center;
  border:0;border-radius:0 11px 11px 0;background:transparent;
  color:#9CA3AF;font-family:inherit;font-size:12px;font-weight:600;cursor:pointer;
}
.acct-remove:hover{background:rgba(239,68,68,.12);color:#FCA5A5}
.acct-remove:focus-visible{outline:2px solid #60A5FA;outline-offset:-2px}
.acct-other-row{border-style:dashed;background:transparent}
.acct-other-row:hover{background:#121826}
.acct-other-icon{
  flex-shrink:0;width:40px;height:40px;border-radius:50%;
  display:inline-flex;align-items:center;justify-content:center;
  border:1px dashed #4B5563;color:#93C5FD;font-size:20px;line-height:1;
}
.acct-other-label{font-size:14.5px;font-weight:600;color:#E5E7EB}
.acct-empty{
  padding:18px 16px;border:1px dashed #2A3142;border-radius:12px;
  font-size:13.5px;line-height:1.5;color:#9CA3AF;text-align:center;
}
.qid-more{display:flex;justify-content:space-between;align-items:center;gap:12px}
.qid-more form{margin:0}
.qid-more-link{display:inline-flex;align-items:center;min-height:44px;padding:0 6px;border:0;background:transparent;color:#93C5FD;font-family:inherit;font-size:13.5px;font-weight:600;text-decoration:none;cursor:pointer}
.qid-more-link:hover{text-decoration:underline}
.qid-more-link:focus-visible{outline:2px solid #60A5FA;outline-offset:2px;border-radius:4px}
.qid-footer{
  display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:0 4px;
  margin:14px 0 0;text-align:center;font-size:12.5px;line-height:1.5;color:#9CA3AF;
}
.qid-footer-links{display:inline-flex;align-items:center;justify-content:center;gap:4px;white-space:nowrap}
.qid-footer a{color:#93C5FD;text-decoration:none}
.qid-footer a:hover{text-decoration:underline}
.qid-footer a:focus-visible{outline:2px solid #60A5FA;outline-offset:2px;border-radius:4px}
.qid-footer a{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;padding:0 6px;font-size:13px}
@media (max-width:720px){
  .qid-card{grid-template-columns:minmax(0,1fr)}
  .qid-left{padding:26px 20px 20px;border-right:0;border-bottom:1px solid #232836}
  .qid-left h1{font-size:24px}
  .qid-right{padding:16px 12px 18px}
  .acct-btn{padding:10px 10px;gap:10px}
  .acct-remove{padding:0 10px}
}
@media (max-width:460px){
  .qid-footer{flex-direction:column;gap:2px}
  .qid-footer-lead-sep{display:none}
}
@media (max-width:400px){
  body{padding:14px 10px}
  .qid-left{padding:22px 16px 18px}
  .acct-btn{padding:10px 8px;gap:8px}
  .acct-badge{padding:3px 7px;font-size:10.5px}
}
`;

function initialsFor(name: string, email: string): string {
  const source = (name || email || '').trim();
  if (!source) return '?';
  const words = source.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]?.[0] ?? ''}${words[words.length - 1]?.[0] ?? ''}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function renderAccountChooserPage(input: {
  clientName: string;
  accounts: RememberedAccount[];
  actionBase: string;
  uid: string;
  signupUrl?: string;
  mailDomain?: string;
}): string {
  const actionBase = String(input.actionBase ?? '').replace(/\/+$/, '');
  const clientName = input.clientName || 'your app';
  const uidEscaped = escapeHtml(input.uid);
  const accounts = Array.isArray(input.accounts) ? input.accounts.slice(0, MAX_ACCOUNTS) : [];
  const chooseAction = `${escapeHtml(actionBase)}/choose`;

  const accountRows = accounts
    .map((account) => {
      const subEscaped = escapeHtml(account.sub);
      const displayEmail = canonicalQuantMailAddress(account, input.mailDomain);
      const emailEscaped = escapeHtml(displayEmail);
      const nameEscaped = escapeHtml(account.name || displayEmail);
      const initials = escapeHtml(initialsFor(account.name, displayEmail));
      const avatar = account.avatarRev
        ? `<img class="acct-avatar" src="/oidc/avatar/${encodeURIComponent(account.sub)}?v=${account.avatarRev}" alt="" width="40" height="40">`
        : `<span class="acct-avatar" aria-hidden="true">${initials}</span>`;
      const badgeClass = account.active ? 'acct-badge acct-badge-active' : 'acct-badge acct-badge-out';
      const badgeText = account.active ? 'Active' : 'Signed out';
      return `<div class="acct-row" data-account-row>
<form method="post" action="${chooseAction}" class="acct-form">
<input type="hidden" name="uid" value="${uidEscaped}">
<input type="hidden" name="account" value="${subEscaped}">
<button type="submit" class="acct-btn" data-account-choose>
${avatar}
<span class="acct-meta"><span class="acct-name">${nameEscaped}</span><span class="acct-email">${emailEscaped}</span></span>
<span class="${badgeClass}">${badgeText}</span>
</button>
</form>
<form method="post" action="${chooseAction}" class="acct-remove-form">
<input type="hidden" name="uid" value="${uidEscaped}">
<input type="hidden" name="intent" value="remove">
<input type="hidden" name="account" value="${subEscaped}">
<button type="submit" class="acct-remove" aria-label="Remove ${emailEscaped}" title="Remove ${emailEscaped}">Remove</button>
</form>
</div>`;
    })
    .join('\n');

  const emptyState = accounts.length === 0
    ? `<p class="acct-empty" data-account-empty>No accounts have been used on this browser yet. Continue with another account to get started.</p>`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0B0D12">
<meta name="description" content="Choose a QuantID account to continue.">
<title>Choose an account · QuantID</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${CHOOSER_CSS}</style>
</head>
<body>
<main class="qid-chooser" data-quantid="account-chooser">
<div class="qid-card">
<section class="qid-left">
<div class="qid-brand">
${QUANTID_MARK_SVG}
<span class="qid-brand-name">QuantID</span>
</div>
<h1>Choose an account</h1>
<p class="qid-lead">to continue to <strong>${escapeHtml(clientName)}</strong></p>
<p class="qid-note">Choose a signed-in account, sign in again, or remove an account from this browser.</p>
</section>
<section class="qid-right" aria-label="Accounts">
${emptyState}
<div class="acct-list">
${accountRows}
</div>
<div class="acct-row acct-other-row" data-account-other>
<form method="post" action="${chooseAction}" class="acct-form">
<input type="hidden" name="uid" value="${uidEscaped}">
<input type="hidden" name="account" value="__other__">
<button type="submit" class="acct-btn" data-account-other-button>
<span class="acct-other-icon" aria-hidden="true">+</span>
<span class="acct-other-label">Use another account</span>
</button>
</form>
</div>
<div class="qid-more">
${input.signupUrl ? `<a class="qid-more-link" data-account-create href="${escapeHtml(input.signupUrl)}">Create account</a>` : '<span></span>'}
<form method="post" action="${escapeHtml(actionBase)}/abort"><button type="submit" class="qid-more-link" data-account-cancel>Cancel</button></form>
</div>
</section>
</div>
<footer class="qid-footer" aria-label="Legal and help">
<span>Protected by QuantID SSO (PKCE)</span>
<span class="qid-footer-lead-sep" aria-hidden="true">&middot;</span>
<span class="qid-footer-links">
<a href="mailto:support@quantmail.in">Help</a>
<span aria-hidden="true">&middot;</span>
<a href="https://quantmail.in/privacy">Privacy</a>
<span aria-hidden="true">&middot;</span>
<a href="https://quantmail.in/terms">Terms</a>
</span>
</footer>
</main>
</body>
</html>`;
  return html;
}
