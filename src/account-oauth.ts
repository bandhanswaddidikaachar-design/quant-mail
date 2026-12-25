import { randomBytes } from 'node:crypto';
import type { AccountCredentials, MailProviderType } from './multi-account-sync.js';

export type OAuthProviderId = 'google' | 'microsoft';
export type OAuthClient = 'web' | 'mobile' | 'desktop';
export type ExternalPresetId = 'google' | 'microsoft' | 'icloud' | 'yahoo' | 'imap';

export interface ExternalProviderInfo {
  id: ExternalPresetId;
  label: string;
  provider: MailProviderType;
  oauthEnabled: boolean;
  imapHost?: string;
  imapPort: number;
  smtpHost?: string;
  smtpPort: number;
  appPasswordUrl?: string;
}

export interface CompletedOAuthAccount {
  ownerId: string;
  provider: 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH';
  email: string;
  displayName: string;
  credentials: AccountCredentials;
}

export class AccountOAuthError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'AccountOAuthError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface PendingState {
  ownerId: string;
  provider: OAuthProviderId;
  redirectUri: string;
  client: OAuthClient;
  consumed: boolean;
  expiresAt: number;
}

const STATE_TTL_MS = 10 * 60_000;
const OAUTH_TIMEOUT_MS = 15_000;

interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  tenantId: string;
}

function readEnv(key: string): string {
  const val = process.env[key];
  return typeof val === 'string' ? val.trim() : '';
}

function getOAuthConfig(provider: OAuthProviderId): OAuthClientConfig | null {
  if (provider === 'google') {
    const clientId = readEnv('GOOGLE_OAUTH_CLIENT_ID');
    const clientSecret = readEnv('GOOGLE_OAUTH_CLIENT_SECRET');
    if (!clientId || !clientSecret) return null;
    return { clientId, clientSecret, tenantId: 'common' };
  }
  const clientId = readEnv('MICROSOFT_OAUTH_CLIENT_ID');
  const clientSecret = readEnv('MICROSOFT_OAUTH_CLIENT_SECRET');
  if (!clientId || !clientSecret) return null;
  const tenantId = readEnv('MICROSOFT_OAUTH_TENANT_ID') || 'common';
  return { clientId, clientSecret, tenantId };
}

export function isOAuthProviderId(value: string): value is OAuthProviderId {
  return value === 'google' || value === 'microsoft';
}

export class AccountOAuthManager {
  private readonly states = new Map<string, PendingState>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  private prune(): void {
    const ts = this.now();
    for (const [key, entry] of this.states) {
      if (entry.expiresAt <= ts) this.states.delete(key);
    }
  }

  listProviders(): ExternalProviderInfo[] {
    return [
      {
        id: 'google',
        label: 'Google / Gmail',
        provider: 'GMAIL_OAUTH',
        oauthEnabled: Boolean(getOAuthConfig('google')),
        imapHost: 'imap.gmail.com',
        imapPort: 993,
        smtpHost: 'smtp.gmail.com',
        smtpPort: 587,
        appPasswordUrl: 'https://myaccount.google.com/apppasswords',
      },
      {
        id: 'microsoft',
        label: 'Outlook / Microsoft 365',
        provider: 'OUTLOOK_GRAPH',
        oauthEnabled: Boolean(getOAuthConfig('microsoft')),
        imapHost: 'outlook.office365.com',
        imapPort: 993,
        smtpHost: 'smtp.office365.com',
        smtpPort: 587,
        appPasswordUrl: 'https://account.live.com/proofs/manage/additional',
      },
      {
        id: 'icloud',
        label: 'iCloud Mail',
        provider: 'CUSTOM_IMAP',
        oauthEnabled: false,
        imapHost: 'imap.mail.me.com',
        imapPort: 993,
        smtpHost: 'smtp.mail.me.com',
        smtpPort: 587,
        appPasswordUrl: 'https://appleid.apple.com/account/manage',
      },
      {
        id: 'yahoo',
        label: 'Yahoo Mail',
        provider: 'CUSTOM_IMAP',
        oauthEnabled: false,
        imapHost: 'imap.mail.yahoo.com',
        imapPort: 993,
        smtpHost: 'smtp.mail.yahoo.com',
        smtpPort: 587,
        appPasswordUrl: 'https://login.yahoo.com/myaccount/security/',
      },
      {
        id: 'imap',
        label: 'Other IMAP / Work Mail',
        provider: 'CUSTOM_IMAP',
        oauthEnabled: false,
        imapPort: 993,
        smtpPort: 587,
      },
    ];
  }

  startOAuth(provider: OAuthProviderId, ownerId: string, origin: string, client: OAuthClient = 'web'): { authUrl: string; provider: OAuthProviderId; state: string } {
    const cleanOwner = ownerId.trim();
    if (!cleanOwner) {
      throw new AccountOAuthError('UNAUTHORIZED', 'Sign in required', 401);
    }
    const cfg = getOAuthConfig(provider);
    if (!cfg) {
      const label = provider === 'google' ? 'Google' : 'Microsoft';
      throw new AccountOAuthError(
        'OAUTH_NOT_CONFIGURED',
        `${label} 1-click OAuth is not configured on this server yet. Connect using an App Password instead.`,
        503,
      );
    }

    this.prune();
    const configured = readEnv('QUANTMAIL_PUBLIC_ORIGIN');
    // A reverse proxy's Host/Forwarded headers are never a production trust anchor.
    const candidate = configured || (process.env.NODE_ENV === 'production' ? '' : origin);
    let publicOrigin: URL;
    try {
      publicOrigin = new URL(candidate);
      if (publicOrigin.protocol !== 'https:' || publicOrigin.username || publicOrigin.password ||
          publicOrigin.pathname !== '/' || publicOrigin.search || publicOrigin.hash) throw new Error();
    } catch {
      throw new AccountOAuthError('OAUTH_NOT_CONFIGURED', 'Configure an HTTPS public origin for OAuth.', 503);
    }
    const redirectUri = `${publicOrigin.origin}/v1/accounts/oauth/${provider}/callback`;
    const state = randomBytes(24).toString('base64url');
    this.states.set(state, {
      ownerId: cleanOwner,
      provider,
      redirectUri,
      client,
      consumed: false,
      expiresAt: this.now() + STATE_TTL_MS,
    });

    if (provider === 'google') {
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile https://mail.google.com/',
        access_type: 'offline',
        prompt: 'consent',
        state,
      });
      return {
        authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
        provider,
        state,
      };
    }

    const params = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile offline_access User.Read Mail.ReadWrite Mail.Send',
      response_mode: 'query',
      prompt: 'select_account',
      state,
    });
    return {
      authUrl: `https://login.microsoftonline.com/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/authorize?${params.toString()}`,
      provider,
      state,
    };
  }

  callbackClient(provider: OAuthProviderId, state: string): OAuthClient {
    this.prune();
    const pending = this.states.get(state.trim());
    return pending?.provider === provider && !pending.consumed ? pending.client : 'web';
  }

  /** An older consent flow (even during token exchange) must not undo a later unlink or replacement. */
  invalidate(ownerId: string, provider: MailProviderType): void {
    for (const [state, pending] of this.states) {
      const type = pending.provider === 'google' ? 'GMAIL_OAUTH' : 'OUTLOOK_GRAPH';
      if (pending.ownerId === ownerId && type === provider) this.states.delete(state);
    }
  }

  async completeOAuth(provider: OAuthProviderId, code: string, state: string, denied = false): Promise<CompletedOAuthAccount> {
    this.prune();
    const cleanState = state.trim();
    const cleanCode = code.trim();
    const pending = this.states.get(cleanState);
    if (!pending || pending.provider !== provider || pending.consumed) {
      throw new AccountOAuthError('INVALID_OAUTH_STATE', 'OAuth session expired or invalid. Please try again.', 400);
    }
    // Consume before handling a denial, malformed callback, or any asynchronous work.
    pending.consumed = true;
    if (denied || !cleanCode) {
      this.states.delete(cleanState);
      throw new AccountOAuthError(denied ? 'OAUTH_DENIED' : 'INVALID_OAUTH_CALLBACK', 'Authorization was not completed.');
    }
    const cfg = getOAuthConfig(provider);
    if (!cfg) {
      this.states.delete(cleanState);
      throw new AccountOAuthError('OAUTH_NOT_CONFIGURED', 'OAuth provider is not configured on this server.', 503);
    }

    const tokenUrl =
      provider === 'google'
        ? 'https://oauth2.googleapis.com/token'
        : `https://login.microsoftonline.com/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/token`;

    const form = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code: cleanCode,
      redirect_uri: pending.redirectUri,
      grant_type: 'authorization_code',
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OAUTH_TIMEOUT_MS);
    try {
      const tokenRes = await this.fetchImpl(tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        redirect: 'error',
        signal: controller.signal,
      });
      const tokenJson = (await tokenRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!tokenRes.ok || !tokenJson) {
        throw new AccountOAuthError('OAUTH_TOKEN_EXCHANGE_FAILED', 'Could not exchange OAuth authorization code.', 502);
      }

      const accessToken = typeof tokenJson['access_token'] === 'string' ? tokenJson['access_token'].trim() : '';
      const refreshToken = typeof tokenJson['refresh_token'] === 'string' ? tokenJson['refresh_token'].trim() : '';
      const expiresIn = typeof tokenJson['expires_in'] === 'number' && Number.isFinite(tokenJson['expires_in'])
        ? tokenJson['expires_in']
        : 3600;
      if (!accessToken) {
        throw new AccountOAuthError('OAUTH_TOKEN_MISSING', 'Provider did not return an access token.', 502);
      }

      const profileUrl =
        provider === 'google'
          ? 'https://www.googleapis.com/oauth2/v3/userinfo'
          : 'https://graph.microsoft.com/v1.0/me';
      const profileRes = await this.fetchImpl(profileUrl, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        redirect: 'error',
        signal: controller.signal,
      });
      const profile = (await profileRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!profileRes.ok || !profile) {
        throw new AccountOAuthError('OAUTH_PROFILE_FAILED', 'Could not fetch account profile from provider.', 502);
      }

      const rawEmail =
        provider === 'google'
          ? profile['email']
          : profile['mail'] || profile['userPrincipalName'];
      const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) || (provider === 'google' && profile['email_verified'] === false)) {
        throw new AccountOAuthError('OAUTH_EMAIL_MISSING', 'Provider did not return an email address.', 502);
      }

      const rawName =
        provider === 'google'
          ? profile['name']
          : profile['displayName'];
      const displayName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : email;

      const credentials: AccountCredentials = {
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        tokenExpiresAt: new Date(this.now() + expiresIn * 1000).toISOString(),
        clientId: cfg.clientId,
        clientSecret: cfg.clientSecret,
        ...(provider === 'microsoft' ? { tenantId: cfg.tenantId } : {}),
      };

      if (this.states.get(cleanState) !== pending || pending.expiresAt <= this.now()) {
        throw new AccountOAuthError('INVALID_OAUTH_STATE', 'OAuth session expired or invalid.');
      }
      return {
        ownerId: pending.ownerId,
        provider: provider === 'google' ? 'GMAIL_OAUTH' : 'OUTLOOK_GRAPH',
        email,
        displayName,
        credentials,
      };
    } catch (error) {
      if (error instanceof AccountOAuthError) throw error;
      throw new AccountOAuthError('OAUTH_NETWORK_ERROR', 'OAuth request failed.', 502);
    } finally {
      this.states.delete(cleanState);
      clearTimeout(timer);
    }
  }
}
