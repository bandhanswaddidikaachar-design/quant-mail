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
import type { DatabaseSync } from 'node:sqlite';
import Provider, { errors } from 'oidc-provider';
import type { AdapterConstructor, UnknownObject } from 'oidc-provider';

import { createQuantIdAdapterClass, revokeGrantEverywhere } from './adapter.js';
import type { QuantIdAccountPort, QuantIdResolvedClient, QuantIdResolvedConfig } from './config.js';
import { QUANT_ID_MOUNT } from './config.js';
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
  };
}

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
      accessTokenFormat: 'jwt',
      accessTokenTTL: 900,
      jwt: { sign: { alg: 'ES256' } },
    };
  };

  // Built fresh for every Provider: oidc-provider may normalise the objects it is given.
  const buildConfiguration = (): UnknownObject => ({
    adapter: Adapter as unknown as AdapterConstructor,
    clients: config.clients.map(clientMetadata),
    jwks: structuredClone(jwks),
    cookies: { keys: [...config.cookieKeys] },
    clientDefaults: { id_token_signed_response_alg: 'ES256' },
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
      profile: ['name', 'preferred_username'],
    },
    findAccount: async (_ctx: unknown, sub: string) => {
      const account = accounts.findAccount(sub);
      if (!account) return undefined;
      return {
        accountId: account.id,
        claims: async () => ({
          sub: account.id,
          email: account.email,
          // Sign-up verifies the address with an emailed code before the account exists, and
          // QuantMail has no way to change an email afterwards, so this is always true.
          email_verified: true,
          name: account.displayName,
          preferred_username: account.handle,
        }),
      };
    },
    interactions: {
      url: (_ctx: unknown, interaction: { uid: string }) => `${QUANT_ID_MOUNT}/interaction/${interaction.uid}`,
    },
    features: {
      devInteractions: { enabled: false },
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
      ctx.body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Quant ID error</title></head><body><h1>Sign-in error</h1>${Object.entries(
        out,
      )
        .map(([key, value]) => `<p><strong>${escapeHtml(key)}</strong>: ${escapeHtml(value)}</p>`)
        .join('')}</body></html>`;
    },
  });

  return {
    clients,
    create(issuer: string): Provider {
      const provider = new Provider(issuer, buildConfiguration());
      provider.proxy = config.trustProxy;
      provider.on('server_error', (_ctx: unknown, error: unknown) => {
        console.error('[quant-id] server_error', error);
      });
      return provider;
    },
  };
}
