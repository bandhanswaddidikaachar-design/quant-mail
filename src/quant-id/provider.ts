/**
 * oidc-provider configuration for Quant ID.
 *
 * - PKCE (S256) is required for every client except ones flagged `pkceExempt`, which config.ts
 *   only allows for confidential clients (Gitea's OAuth2 source does not send PKCE).
 * - Resource indicators (RFC 8707): an access token for a resource is a JWT (ES256) with a single
 *   audience. A request without `resource` gets an opaque token that only works for userinfo.
 * - Introspection and revocation are enabled.
 * - Only the `code` response type is enabled, so the implicit grant (`id_token`, `code id_token`)
 *   is unavailable. Grants are limited to authorization_code and refresh_token (config.ts).
 */
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import Provider, { errors, interactionPolicy } from 'oidc-provider';
import type { AdapterConstructor, UnknownObject } from 'oidc-provider';

import { readAvatar } from './account-portal.js';
import { createQuantIdAdapterClass, revokeGrantEverywhere } from './adapter.js';
import { FRESH_LOGIN_SKIP_CHOOSER_WINDOW_MS, readAccountsCookie, readSignedOutCookie } from './chooser.js';
import type { QuantIdAccountPort, QuantIdResolvedClient, QuantIdResolvedConfig } from './config.js';
import { QUANT_ID_MOUNT, QUANTY_MAIL_CLIENT_ID } from './config.js';
import type { QuantIdPrivateJwk } from './keystore.js';

const DAY = 24 * 60 * 60;

/** Models whose second consume() is a replay that must revoke the grant. */
const SINGLE_USE_MODELS = new Set(['AuthorizationCode', 'RefreshToken', 'DeviceCode', 'BackchannelAuthenticationRequest']);

interface ClientLike {
  clientId: string;
  clientAuthMethod?: string;
  redirectUris?: string[];
}

interface TokenLike {
  clientId?: string;
}

export interface QuantIdProviderDeps {
  config: QuantIdResolvedConfig;
  db: DatabaseSync;
  keys: QuantIdPrivateJwk[];
  accounts: QuantIdAccountPort;
  now?: () => number;
  sessionsValidAfter?(accountId: string): number;
  browserAccountId?(req: IncomingMessage): string | null;
  isTotpEnabled?(accountId: string): boolean;
}

/** Shared, issuer-independent state. One instance per server, reused for every issuer. */
export interface QuantIdProviderFactory {
  create(issuer: string): Provider;
  clients: ReadonlyMap<string, QuantIdResolvedClient>;
}

const escapeHtml = (value: unknown): string =>
  String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function clientMetadata(client: QuantIdResolvedClient): UnknownObject {
  return {
    client_id: client.clientId,
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    redirect_uris: client.redirectUris,
    token_endpoint_auth_method: client.authMethod,
    grant_types: client.grantTypes,
    response_types: ['code'],
    // oidc-provider defaults every client to `web` (consts/client_attributes.js DEFAULTS) and
    // then rejects app-scheme/loopback redirects. config.ts derives or validates this value.
    application_type: client.applicationType,
    ...(client.backchannelLogoutUri ? { backchannel_logout_uri: client.backchannelLogoutUri } : {}),
    ...(client.backchannelLogoutSessionRequired !== undefined
      ? { backchannel_logout_session_required: client.backchannelLogoutSessionRequired }
      : {}),
  };
}

const BACKCHANNEL_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function createQuantIdProviderFactory(deps: QuantIdProviderDeps): QuantIdProviderFactory {
  const { config, db, keys, accounts } = deps;
  const clients = new Map(config.clients.map((client) => [client.clientId, client]));

  const Adapter = createQuantIdAdapterClass(db, {
    onConsumed(model, _id, grantId) {
      if (!SINGLE_USE_MODELS.has(model)) return;
      if (grantId) revokeGrantEverywhere(db, grantId);
      throw new errors.InvalidGrant(`${model === 'AuthorizationCode' ? 'authorization code' : 'grant'} already consumed`);
    },
  });

  const jwks = {
    keys: keys.map((key) => ({ kty: key.kty, crv: key.crv, x: key.x, y: key.y, d: key.d, kid: key.kid, alg: key.alg, use: key.use })),
  };

  const getResourceServerInfo = async (_ctx: unknown, resourceIndicator: string, client: ClientLike): Promise<UnknownObject> => {
    const policy = clients.get(client.clientId);
    const server = config.resourceServers.get(resourceIndicator);
    if (!policy || !server || !policy.resources.includes(resourceIndicator)) {
      throw new errors.InvalidTarget('the client is not allowed to request this resource');
    }
    const available = server.scope.split(/\s+/).filter(Boolean);
    const allowed = policy.scopes === null ? available : available.filter((scope) => policy.scopes?.includes(scope));
    return {
      scope: allowed.join(' '),
      audience: server.audience,
      // Opaque for the QuantMail API client, so that revoking takes effect on the next call.
      accessTokenFormat: client.clientId === QUANTY_MAIL_CLIENT_ID ? 'opaque' : 'jwt',
      accessTokenTTL: 900,
      jwt: { sign: { alg: 'ES256' } },
    };
  };

  // Interactive requests go through the account chooser unless this browser has a single active,
  // freshly authenticated account and the request did not ask for select_account, login, or max_age.
  // With prompt=none the session is used silently unless that account was signed out in this browser.
  const buildPolicy = () => {
    const policy = interactionPolicy.base();
    policy.get('login').checks.add(
      new interactionPolicy.Check('account_choice', 'End-User must choose an account', 'login_required', (ctx) => {
        const { oidc, req } = ctx as {
          oidc: {
            session?: { accountId?: string; loginTs?: number; amr?: string[] };
            result?: { login?: unknown };
            params?: { prompt?: unknown; max_age?: unknown };
          };
          req: IncomingMessage;
        };
        const accountId = oidc.session?.accountId;
        if (!accountId || oidc.result?.login) return false;
        const prompts = String(oidc.params?.prompt ?? '')
          .split(' ')
          .filter(Boolean);
        const signingSecret = config.cookieKeys[0] ?? '';
        const signedOut = readSignedOutCookie(req.headers.cookie, signingSecret).includes(accountId);
        const loginTs = typeof oidc.session?.loginTs === 'number' ? oidc.session.loginTs : 0;
        let revoked = false;
        if (deps.sessionsValidAfter) {
          try {
            const validAfter = deps.sessionsValidAfter(accountId);
            revoked = validAfter > 0 && loginTs < validAfter;
          } catch {
            revoked = true;
          }
        }

        // Fail closed when MFA status cannot be read, or when TOTP is enabled without MFA in this session.
        let mfaBlocked = false;
        if (deps.isTotpEnabled) {
          try {
            if (deps.isTotpEnabled(accountId)) {
              const amr = Array.isArray(oidc.session?.amr) ? oidc.session.amr : [];
              if (!amr.includes('otp') && !amr.includes('hwk')) mfaBlocked = true;
            }
          } catch {
            mfaBlocked = true;
          }
        }

        if (prompts.includes('none')) return signedOut || revoked || mfaBlocked;
        if (signedOut || revoked || mfaBlocked) return true;

        const rawSelect = req.headers['x-quantid-select-account'];
        const selectAccount =
          rawSelect === '1' || (Array.isArray(rawSelect) && rawSelect.includes('1')) || prompts.includes('select_account');
        if (selectAccount || prompts.includes('login') || oidc.params?.max_age !== undefined) return true;

        const browserSub = deps.browserAccountId?.(req) ?? null;
        if (browserSub !== null && browserSub !== accountId) return true;

        const remembered = readAccountsCookie(req.headers.cookie, signingSecret);
        if (remembered.length > 1) return true;
        if (remembered.length === 1) {
          const only = remembered[0];
          if (!only || only.sub !== accountId || !only.active) return true;
        }

        const nowMs = (deps.now ?? Date.now)();
        const authMs = loginTs > 0 ? loginTs * 1000 : (remembered[0]?.lastUsedAt ?? 0);
        const ageMs = nowMs - authMs;
        if (authMs > 0 && ageMs >= -60_000 && ageMs <= FRESH_LOGIN_SKIP_CHOOSER_WINDOW_MS) {
          return false;
        }
        return true;
      }),
    );
    return policy;
  };

  // Built fresh for every Provider: oidc-provider may normalise the objects it is given.
  const buildConfiguration = (issuer: string): UnknownObject => {
    const issuerOrigin = new URL(issuer).origin;
    return {
    adapter: Adapter as unknown as AdapterConstructor,
    clients: config.clients.map(clientMetadata),
    jwks: structuredClone(jwks),
    cookies: { keys: [...config.cookieKeys] },
    clientDefaults: { id_token_signed_response_alg: 'ES256' },
    // oidc-provider's default keeps profile/email claims out of the ID token and expects
    // relying parties to call userinfo; clients that only read the ID token (self-hosted OIDC)
    // need the requested claims in the ID token itself.
    conformIdTokenClaims: false,
    // oidc-provider defaults to ['code id_token', 'code', 'id_token', 'none'], which enables the
    // implicit grant and front-channel id_token delivery. Only Authorization Code (+ PKCE) is allowed.
    responseTypes: ['code'],
    pkce: {
      required: (_ctx: unknown, client: ClientLike) => clients.get(client.clientId)?.pkceExempt !== true,
    },
    scopes: ['openid', 'offline_access', 'email', 'profile'],
    claims: {
      acr: null,
      auth_time: null,
      iss: null,
      sid: null,
      openid: ['sub'],
      email: ['email', 'email_verified'],
      profile: ['name', 'preferred_username', 'picture', 'groups', 'updated_at'],
    },
    findAccount: async (_ctx: unknown, sub: string) => {
      const account = accounts.findAccount(sub);
      if (!account) return undefined;
      return {
        accountId: account.id,
        claims: async () => {
          const avatar =
            accounts.avatarInfo?.(account.id) ??
            (() => {
              try {
                const stored = readAvatar(config.dataDir, account.id);
                return stored ? { hasAvatar: true, rev: stored.rev } : null;
              } catch {
                return null;
              }
            })();
          const rawGroups = accounts.groupsForAccount?.(account.id) ?? [];
          const groups = Array.isArray(rawGroups)
            ? rawGroups.filter((group): group is string => typeof group === 'string' && group.length > 0 && group.length <= 128)
            : [];
          let updatedAt: number | undefined;
          const rawUpdated = accounts.updatedAtForAccount?.(account.id);
          if (typeof rawUpdated === 'number' && Number.isFinite(rawUpdated) && rawUpdated > 0) {
            updatedAt = Math.floor(rawUpdated > 1e12 ? rawUpdated / 1000 : rawUpdated);
          }
          const picture =
            avatar && avatar.hasAvatar && typeof avatar.rev === 'number' && Number.isFinite(avatar.rev)
              ? `${issuerOrigin}${QUANT_ID_MOUNT}/avatar/${encodeURIComponent(account.id)}?v=${avatar.rev}`
              : undefined;
          return {
            sub: account.id,
            email: account.email,
            // Sign-up verifies the address with an emailed code before the account exists, and
            // QuantMail has no way to change an email afterwards, so this is always true.
            email_verified: true,
            name: account.displayName,
            preferred_username: account.handle,
            groups,
            ...(picture !== undefined ? { picture } : {}),
            ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
          };
        },
      };
    },
    interactions: {
      policy: buildPolicy(),
      url: (ctx: unknown, interaction: { uid: string }) => {
        const req = (ctx as { req?: IncomingMessage }).req;
        const raw = req?.headers['x-quantid-select-account'];
        const selectAccount = raw === '1' || (Array.isArray(raw) && raw.includes('1'));
        return `${QUANT_ID_MOUNT}/interaction/${interaction.uid}${selectAccount ? '?select_account=1' : ''}`;
      },
    },
    features: {
      devInteractions: { enabled: false },
      // Discovery advertises backchannel_logout_supported and backchannel_logout_session_supported.
      backchannelLogout: { enabled: true },
      introspection: {
        enabled: true,
        // A client may only introspect tokens issued to itself (inactive otherwise), so one
        // relying party cannot read another's tokens or confirm they are live.
        allowedPolicy: async (_ctx: unknown, client: ClientLike, token: TokenLike) => token.clientId === client.clientId,
      },
      revocation: {
        enabled: true,
        allowedPolicy: async (_ctx: unknown, client: ClientLike, token: TokenLike) => {
          if (token.clientId === client.clientId) return true;
          // Public clients get a silent success so they cannot probe for valid tokens.
          if (client.clientAuthMethod === 'none') return false;
          throw new errors.InvalidRequest('client is not authorized to revoke the presented token');
        },
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: async (_ctx: unknown, _client: unknown, oneOf?: string[]) => oneOf,
        useGrantedResource: async () => true,
        getResourceServerInfo,
      },
    },
    // oidc-provider adds an SSRF-protected undici dispatcher that blocks special-use addresses.
    // QuantID clients are admin-configured static entries (config.ts requires https, or http on
    // loopback in dev/test), so keep loopback receivers reachable outside production.
    fetch: (url: string, options?: RequestInit & { dispatcher?: unknown }) => {
      if (!config.production && options && 'dispatcher' in options) {
        try {
          const target = new URL(String(url));
          if (BACKCHANNEL_LOOPBACK_HOSTS.has(target.hostname)) {
            const { dispatcher: _dispatcher, ...rest } = options;
            return fetch(target, rest as RequestInit);
          }
        } catch {
          // fall through to the default fetch call
        }
      }
      return fetch(url, options as RequestInit | undefined);
    },
    clientBasedCORS: (_ctx: unknown, origin: string, client: ClientLike) =>
      (client.redirectUris ?? []).some((uri) => URL.canParse(uri) && new URL(uri).origin === origin),
    ttl: {
      AccessToken: 900,
      AuthorizationCode: 60,
      ClientCredentials: 900,
      IdToken: 3600,
      Interaction: 3600,
      RefreshToken: 30 * DAY,
      Grant: 30 * DAY,
      Session: 14 * DAY,
    },
    renderError: async (ctx: { type: string; body: string; set(name: string, value: string): void }, out: Record<string, unknown>) => {
      ctx.type = 'html';
      ctx.set('Cache-Control', 'no-store');
      ctx.set('X-Content-Type-Options', 'nosniff');
      ctx.set('X-Frame-Options', 'DENY');
      ctx.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      ctx.body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>QuantID error</title></head><body><h1>Sign-in error</h1>${Object.entries(
        out,
      )
        .map(([key, value]) => `<p><strong>${escapeHtml(key)}</strong>: ${escapeHtml(value)}</p>`)
        .join('')}</body></html>`;
    },
  };
  };

  return {
    clients,
    create(issuer: string): Provider {
      const provider = new Provider(issuer, buildConfiguration(issuer));
      provider.proxy = config.trustProxy;
      provider.on('server_error', (_ctx: unknown, error: unknown) => {
        console.error('[quant-id] server_error', error);
      });
      return provider;
    },
  };
}
