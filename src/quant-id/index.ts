/**
 * Quant ID entry point, loaded lazily by server.ts on the first /oidc request so oidc-provider
 * (and Koa) are never loaded while the feature flag is off.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type Provider from 'oidc-provider';

import { openQuantIdDatabase, revokeAccountEverywhere } from './adapter.js';
import type { QuantIdAccountPort, QuantIdHandler, QuantIdResolvedConfig } from './config.js';
import { QUANT_ID_MOUNT } from './config.js';
import { handleInteractionRequest, type QuantIdInteractionDeps } from './interactions.js';
import { loadOrCreateSigningKeys } from './keystore.js';
import { createQuantIdProviderFactory } from './provider.js';
import { createLoginThrottle } from './rate-limit.js';

const INTERACTION_PREFIX = `${QUANT_ID_MOUNT}/interaction/`;
const HOST_PATTERN = /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const MAX_DERIVED_ISSUERS = 16;

type ProviderCallback = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

interface ProviderEntry {
  provider: Provider;
  callback: ProviderCallback;
}

function sendText(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(message);
}

export function createQuantIdHandler(config: QuantIdResolvedConfig, accounts: QuantIdAccountPort): QuantIdHandler {
  const db = openQuantIdDatabase(config.dbPath);
  if (config.keySecret === null) {
    console.warn('[quant-id] QUANTID_KEY_SECRET is not set; using an ephemeral signing key that changes on restart');
  }
  const keys = loadOrCreateSigningKeys(db, config.keySecret);
  const factory = createQuantIdProviderFactory({ config, db, keys, accounts });
  const providers = new Map<string, ProviderEntry>();
  const interactionDeps: QuantIdInteractionDeps = {
    accounts,
    throttle: createLoginThrottle(config.loginLimits),
    trustProxy: config.trustProxy,
    clientName: (clientId) => factory.clients.get(clientId)?.clientName ?? clientId,
  };
  let closed = false;

  const entryFor = (issuer: string): ProviderEntry => {
    let entry = providers.get(issuer);
    if (!entry) {
      const provider = factory.create(issuer);
      entry = { provider, callback: provider.callback() as ProviderCallback };
      providers.set(issuer, entry);
    }
    return entry;
  };

  const resolveIssuer = (req: IncomingMessage): string | null => {
    if (config.issuer) return config.issuer;
    // Dev mode only (config.ts requires QUANTID_ISSUER otherwise).
    const host = req.headers.host;
    if (typeof host !== 'string' || !HOST_PATTERN.test(host)) return null;
    const issuer = `http://${host.toLowerCase()}${QUANT_ID_MOUNT}`;
    if (!providers.has(issuer) && providers.size >= MAX_DERIVED_ISSUERS) return null;
    return issuer;
  };

  return {
    async handle(req, res, rawPath) {
      if (closed) return sendText(res, 503, 'Quant ID is shutting down');
      const issuer = resolveIssuer(req);
      if (!issuer) return sendText(res, 400, 'Invalid Host header');
      const entry = entryFor(issuer);

      if (rawPath.startsWith(INTERACTION_PREFIX)) {
        await handleInteractionRequest(entry.provider, interactionDeps, req, res, rawPath.slice(INTERACTION_PREFIX.length));
        return;
      }

      // Normalise absolute-form request targets (http://host/oidc/...) to origin-form.
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      const url = `${parsed.pathname}${parsed.search}`;
      if (!url.startsWith(QUANT_ID_MOUNT)) return sendText(res, 404, 'Not found');
      let stripped = url.slice(QUANT_ID_MOUNT.length);
      if (!stripped.startsWith('/')) stripped = `/${stripped}`;
      // oidc-provider derives its mount path from req.originalUrl minus req.url.
      (req as IncomingMessage & { originalUrl?: string }).originalUrl = url;
      req.url = stripped;
      await entry.callback(req, res);
    },
    revokeAccount(accountId) {
      if (closed) throw new Error('Quant ID is closed');
      return revokeAccountEverywhere(db, accountId);
    },
    async close() {
      if (closed) return;
      closed = true;
      providers.clear();
      db.close();
    },
  };
}
