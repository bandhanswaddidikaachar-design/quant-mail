/**
 * Quant ID login and consent pages, mounted at /oidc/interaction/:uid.
 *
 * GET  /oidc/interaction/:uid          renders the login form or the consent page
 * POST /oidc/interaction/:uid/login    checks the QuantMail password
 * POST /oidc/interaction/:uid/confirm  records consent in a Grant
 * POST /oidc/interaction/:uid/abort    ends the request with access_denied
 *
 * POSTs must be urlencoded, at most 16 KiB, and come from the issuer's own origin.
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

function sendPage(res: ServerResponse, status: number, title: string, body: string, details: InteractionDetails | null): void {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - Quant ID</title>
<style>
body{font-family:system-ui,sans-serif;max-width:24rem;margin:3rem auto;padding:0 1rem;color:#1f2328}
label{display:block;margin:.75rem 0 .25rem}input{width:100%;padding:.5rem;box-sizing:border-box}
button{margin-top:1rem;padding:.5rem 1rem}.error{color:#b3261e}ul{padding-left:1.25rem}
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${body}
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
    `default-src 'none'; style-src 'unsafe-inline'; form-action ${formActionSources(details)}; frame-ancestors 'none'; base-uri 'none'`,
  );
  if (res.req?.method?.toUpperCase() === 'HEAD') {
    res.end();
    return;
  }
  res.end(html);
}

function loginPage(
  res: ServerResponse,
  details: InteractionDetails,
  clientName: string,
  status = 200,
  error?: string,
): void {
  const body = `<p>Sign in with your QuantMail account to continue to <strong>${escapeHtml(clientName)}</strong>.</p>
${error ? `<p class="error" role="alert" data-quantid="login-error">${escapeHtml(error)}</p>` : ''}
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${escapeHtml(details.uid)}/login" data-quantid="login-form">
<label for="identifier">Email or handle</label>
<input id="identifier" name="identifier" autocomplete="username" required autofocus>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
</form>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${escapeHtml(details.uid)}/abort"><button type="submit">Cancel</button></form>`;
  sendPage(res, status, 'Sign in', body, details);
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
  const list = items.length > 0 ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '';
  const body = `<p><strong>${escapeHtml(clientName)}</strong> is asking for access to your account.</p>
${list}
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${escapeHtml(details.uid)}/confirm" data-quantid="consent-form">
<button type="submit" autofocus>Allow</button>
</form>
<form method="post" action="${QUANT_ID_MOUNT}/interaction/${escapeHtml(details.uid)}/abort" data-quantid="abort-form">
<button type="submit">Deny</button>
</form>`;
  sendPage(res, 200, 'Allow access', body, details);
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
 * e.g. `<uid>` or `<uid>/login`.
 */
export async function handleInteractionRequest(
  provider: Provider,
  deps: QuantIdInteractionDeps,
  req: IncomingMessage,
  res: ServerResponse,
  subPath: string,
): Promise<void> {
  const [uid, action, extra] = subPath.split('/');
  const method = (req.method ?? 'GET').toUpperCase();
  let details: InteractionDetails | null = null;
  try {
    if (!uid || !UID_PATTERN.test(uid) || extra !== undefined) throw new HttpError(404, 'Not found');
    const isGet = action === undefined && (method === 'GET' || method === 'HEAD');
    const isPost = method === 'POST' && (action === 'login' || action === 'confirm' || action === 'abort');
    if (!isGet && !isPost) throw new HttpError(action === undefined || isPostAction(action) ? 405 : 404, 'Not allowed');

    details = await provider.interactionDetails(req, res);
    if (details.uid !== uid) throw new HttpError(400, 'This sign-in request does not match your browser session');
    const clientName = deps.clientName(String(details.params['client_id'] ?? ''));

    if (isGet) {
      if (details.prompt.name === 'login') return loginPage(res, details, clientName);
      if (details.prompt.name === 'consent') return consentPage(res, details, clientName);
      throw new HttpError(400, 'Unsupported sign-in step');
    }

    assertSameOrigin(req, provider.issuer);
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

    if (action === 'login') {
      if (details.prompt.name !== 'login') throw new HttpError(400, 'This sign-in request is not waiting for a password');
      const identifier = form.get('identifier')?.trim() ?? '';
      const password = form.get('password') ?? '';
      if (!identifier || !password) return loginPage(res, details, clientName, 400, 'Enter your email/handle and password');
      // Throttle before scrypt. The account key is the resolved user id, so the email and the
      // handle of one account share a budget; unknown identifiers are keyed by their text.
      const accountKey = deps.accounts.accountIdFor(identifier) ?? `unknown:${identifier.toLowerCase()}`;
      const retryAfter = deps.throttle.check(clientIp(req, deps.trustProxy), accountKey);
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        return loginPage(res, details, clientName, 429, 'Too many sign-in attempts. Wait a few minutes and try again.');
      }
      const account = await deps.accounts.authenticate(identifier, password);
      if (!account) return loginPage(res, details, clientName, 401, 'Invalid email/handle or password');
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
  return action === 'login' || action === 'confirm' || action === 'abort';
}
