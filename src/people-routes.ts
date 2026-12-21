/**
 * People (saved contacts) REST routes: /v1/people/*. Owned by the people/files backend workstream.
 * Contract: $TEMP/kilo/qm-engines-contract.md section "People".
 */
import { RouteError, badRequest, decodeSegment, notFound, type DomainRoutes, type RouteContext } from './route-context.js';
import { CONTACT_SORTS, PeopleStore, type Contact, type ContactSort, type ListContactsOptions, type ListContactsResult } from './people-engine.js';

export interface PeopleRoutesOptions {
  /** SQLite file path or ':memory:'. */
  dbPath: string;
  now?: () => Date;
  /** Frequent correspondents from mail, for GET /v1/people/suggestions. */
  frequentContacts?: (ownerId: string, q: string | undefined, limit: number) => Array<{ name: string; email: string; count?: number; lastContactedAt?: string }>;
}

export interface SavedContactMatch {
  name: string;
  email: string;
}

export interface PeopleRoutes extends DomainRoutes {
  /** Saved contacts matching q (name or email), for merging into GET /v1/contacts autocomplete. */
  searchSaved(ownerId: string, q: string | undefined, limit: number): SavedContactMatch[];
  listContacts(ownerId: string, opts?: ListContactsOptions): ListContactsResult;
  createContact(ownerId: string, raw: unknown): Contact;
}

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const SUGGESTION_DEFAULT = 10;
const SUGGESTION_MAX = 50;

function parseLimit(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw badRequest('limit must be a positive integer');
  const n = Number(raw);
  if (n < 1) throw badRequest('limit must be a positive integer');
  return Math.min(n, max);
}

function parseBool(raw: string | null, name: string): boolean | undefined {
  if (raw === null || raw === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw badRequest(`${name} must be true or false`);
}

function methodNotAllowed(allowed: string): RouteError {
  return new RouteError('METHOD_NOT_ALLOWED', 405, `Method not allowed; use ${allowed}`);
}

export function createPeopleRoutes(options: PeopleRoutesOptions): PeopleRoutes {
  const store = new PeopleStore({ dbPath: options.dbPath, ...(options.now ? { now: options.now } : {}) });

  return {
    async handle(ctx: RouteContext): Promise<boolean> {
      if (ctx.pathname !== '/v1/people' && !ctx.pathname.startsWith('/v1/people/')) return false;
      const { method, ownerId } = ctx;
      const segments = ctx.pathname.split('/').filter(Boolean).slice(2); // after v1, people

      // /v1/people
      if (segments.length === 0) {
        if (method === 'GET') {
          const sortRaw = ctx.query.get('sort');
          if (sortRaw && !(CONTACT_SORTS as readonly string[]).includes(sortRaw)) {
            throw badRequest(`sort must be one of: ${CONTACT_SORTS.join(', ')}`);
          }
          const favorite = parseBool(ctx.query.get('favorite'), 'favorite');
          const q = ctx.query.get('q') ?? undefined;
          const category = ctx.query.get('category') ?? undefined;
          const cursor = ctx.query.get('cursor') ?? undefined;
          const result = store.list(ownerId, {
            ...(q ? { q } : {}),
            ...(favorite !== undefined ? { favorite } : {}),
            ...(category ? { category } : {}),
            ...(sortRaw ? { sort: sortRaw as ContactSort } : {}),
            limit: parseLimit(ctx.query.get('limit'), 50, 200),
            ...(cursor ? { cursor } : {}),
          });
          ctx.sendJson(200, result);
          return true;
        }
        if (method === 'POST') {
          const body = await ctx.readJson(MAX_JSON_BYTES);
          ctx.sendJson(201, { contact: store.create(ownerId, body) });
          return true;
        }
        throw methodNotAllowed('GET or POST');
      }

      const first = segments[0] ?? '';

      // Fixed sub-resources (must precede :id).
      if (first === 'categories') {
        if (segments.length === 1) {
          if (method === 'GET') {
            ctx.sendJson(200, { categories: store.listCategories(ownerId) });
            return true;
          }
          if (method === 'POST') {
            const body = await ctx.readJson(MAX_JSON_BYTES);
            ctx.sendJson(201, { category: store.createCategory(ownerId, body) });
            return true;
          }
          throw methodNotAllowed('GET or POST');
        }
        if (segments.length === 2) {
          if (method !== 'DELETE') throw methodNotAllowed('DELETE');
          store.deleteCategory(ownerId, decodeSegment(segments[1]));
          ctx.sendRaw(204, '', {});
          return true;
        }
        throw notFound('Route not found', 'ROUTE_NOT_FOUND');
      }

      if (first === 'suggestions' && segments.length === 1) {
        if (method !== 'GET') throw methodNotAllowed('GET');
        const limit = parseLimit(ctx.query.get('limit'), SUGGESTION_DEFAULT, SUGGESTION_MAX);
        const q = ctx.query.get('q')?.trim() || undefined;
        const saved = store.savedEmails(ownerId);
        const raw = options.frequentContacts ? options.frequentContacts(ownerId, q, limit + saved.size) : [];
        const seen = new Set<string>();
        const suggestions: Array<{ name: string; email: string; count?: number; lastContactedAt?: string }> = [];
        for (const s of raw) {
          const email = s.email.trim().toLowerCase();
          if (!email || saved.has(email) || seen.has(email)) continue;
          seen.add(email);
          suggestions.push({
            name: s.name,
            email,
            ...(s.count !== undefined ? { count: s.count } : {}),
            ...(s.lastContactedAt ? { lastContactedAt: s.lastContactedAt } : {}),
          });
          if (suggestions.length >= limit) break;
        }
        ctx.sendJson(200, { suggestions });
        return true;
      }

      if (first === 'export.vcf' && segments.length === 1) {
        if (method !== 'GET') throw methodNotAllowed('GET');
        ctx.sendRaw(200, store.exportVcf(ownerId), {
          'Content-Type': 'text/vcard; charset=utf-8',
          'Content-Disposition': 'attachment; filename="contacts.vcf"',
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return true;
      }

      if (first === 'import' && segments.length === 1) {
        if (method !== 'POST') throw methodNotAllowed('POST');
        const body = await ctx.readJson(MAX_IMPORT_BYTES);
        if (typeof body.vcf !== 'string' || body.vcf.trim() === '') throw badRequest('vcf must be a non-empty string');
        ctx.sendJson(200, store.importVcf(ownerId, body.vcf));
        return true;
      }

      // /v1/people/:id[/photo]
      const id = decodeSegment(first);
      if (segments.length === 1) {
        if (method === 'GET') {
          ctx.sendJson(200, { contact: store.get(ownerId, id) });
          return true;
        }
        if (method === 'PATCH') {
          const body = await ctx.readJson(MAX_JSON_BYTES);
          ctx.sendJson(200, { contact: store.update(ownerId, id, body) });
          return true;
        }
        if (method === 'DELETE') {
          store.delete(ownerId, id);
          ctx.sendRaw(204, '', {});
          return true;
        }
        throw methodNotAllowed('GET, PATCH or DELETE');
      }

      if (segments.length === 2 && segments[1] === 'photo') {
        if (method === 'GET') {
          const photo = store.getPhoto(ownerId, id);
          ctx.sendRaw(200, photo.data, {
            'Content-Type': photo.mime,
            'Content-Length': String(photo.data.length),
            'Cache-Control': 'private, no-cache',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'",
          });
          return true;
        }
        if (method === 'PUT') {
          const body = await ctx.readJson(MAX_JSON_BYTES);
          ctx.sendJson(200, { contact: store.setPhoto(ownerId, id, body.dataUrl) });
          return true;
        }
        if (method === 'DELETE') {
          store.deletePhoto(ownerId, id);
          ctx.sendRaw(204, '', {});
          return true;
        }
        throw methodNotAllowed('GET, PUT or DELETE');
      }

      throw notFound('Route not found', 'ROUTE_NOT_FOUND');
    },

    searchSaved(ownerId: string, q: string | undefined, limit: number): SavedContactMatch[] {
      return store.searchSaved(ownerId, q, limit);
    },

    listContacts(ownerId: string, opts: ListContactsOptions = {}): ListContactsResult {
      return store.list(ownerId, opts);
    },

    createContact(ownerId: string, raw: unknown): Contact {
      return store.create(ownerId, raw);
    },

    close(): void {
      store.close();
    },
  };
}
