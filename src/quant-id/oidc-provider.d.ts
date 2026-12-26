/**
 * Minimal local typings for oidc-provider v9. The published package ships no type
 * declarations, so this covers only the surface Quant ID uses. Written against oidc-provider
 * 9.16.1 (pinned exactly in package.json); recheck these shapes when bumping it.
 */
declare module 'oidc-provider' {
  import type { IncomingMessage, ServerResponse } from 'node:http';

  export type UnknownObject = Record<string, unknown>;

  export interface AdapterPayload {
    [key: string]: unknown;
    grantId?: string;
    userCode?: string;
    uid?: string;
    consumed?: unknown;
  }

  export interface Adapter {
    upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void>;
    find(id: string): Promise<AdapterPayload | undefined>;
    findByUserCode(userCode: string): Promise<AdapterPayload | undefined>;
    findByUid(uid: string): Promise<AdapterPayload | undefined>;
    consume(id: string): Promise<void>;
    destroy(id: string): Promise<void>;
    revokeByGrantId(grantId: string): Promise<void>;
  }

  export interface AdapterConstructor {
    new (name: string): Adapter;
  }

  export interface PolicyCheck {
    reason: string;
  }

  export interface PolicyPrompts {
    get(name: string): { checks: { add(check: PolicyCheck): void } };
  }

  export const interactionPolicy: {
    base(): PolicyPrompts;
    Check: new (reason: string, description: string, error: string, check: (ctx: unknown) => boolean) => PolicyCheck;
  };

  export interface InteractionModel {
    session?: unknown;
    exp: number;
    save(ttl: number): Promise<unknown>;
  }

  export interface InteractionDetails {
    uid: string;
    returnTo: string;
    prompt: { name: string; reasons: string[]; details: UnknownObject };
    params: UnknownObject;
    session?: { accountId?: string; uid?: string };
    grantId?: string;
  }

  export interface GrantInstance {
    accountId?: string;
    clientId?: string;
    addOIDCScope(scope: string): void;
    addOIDCClaims(claims: string[]): void;
    addResourceScope(resource: string, scope: string): void;
    save(ttl?: number): Promise<string>;
  }

  export interface GrantStatic {
    new (properties: { accountId: string; clientId: string }): GrantInstance;
    find(id: string): Promise<GrantInstance | undefined>;
  }

  export interface ClientInfo {
    clientId: string;
    [key: string]: unknown;
  }

  export type OidcErrorConstructor = new (description?: string, detail?: string) => Error;

  export const errors: {
    InvalidGrant: OidcErrorConstructor;
    InvalidRequest: OidcErrorConstructor;
    InvalidTarget: OidcErrorConstructor;
    [name: string]: OidcErrorConstructor;
  };

  export default class Provider {
    constructor(issuer: string, configuration?: UnknownObject);
    readonly issuer: string;
    proxy: boolean;
    readonly Grant: GrantStatic;
    readonly AccessToken: {
      find(value: string): Promise<
        | { accountId?: string; clientId?: string; scope?: string; aud?: string | string[]; grantId?: string; isExpired?: boolean }
        | undefined
      >;
    };
    readonly Interaction: { find(uid: string): Promise<InteractionModel | undefined> };
    readonly Session: { findByUid(uid: string): Promise<{ destroy(): Promise<void> } | undefined> };
    callback(): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    interactionDetails(req: IncomingMessage, res: ServerResponse): Promise<InteractionDetails>;
    interactionFinished(
      req: IncomingMessage,
      res: ServerResponse,
      result: UnknownObject,
      options?: { mergeWithLastSubmission?: boolean },
    ): Promise<void>;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }
}
