/**
 * Shared request context for domain route modules (calendar, people, files).
 *
 * Each domain exports a factory returning a DomainRoutes handler. server.ts builds one
 * RouteContext per authenticated /v1 request and offers it to each handler in turn; the
 * first handler that returns true owns the response. Handlers throw RouteError for
 * client errors; server.ts maps it to `{ error: { code, message } }` with `status`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CalendarEvent } from './calendar-engine.js';

export class RouteError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RouteError';
  }
}

export const badRequest = (message: string, code = 'INVALID_INPUT'): RouteError => new RouteError(code, 400, message);
export const notFound = (message: string, code = 'NOT_FOUND'): RouteError => new RouteError(code, 404, message);
export const conflict = (message: string, code = 'CONFLICT'): RouteError => new RouteError(code, 409, message);
export const forbidden = (message: string, code = 'FORBIDDEN'): RouteError => new RouteError(code, 403, message);

export interface RouteContext {
  method: string;
  /** Normalized path, always starting with /v1/. */
  pathname: string;
  query: URLSearchParams;
  /** Authenticated owner (session or API key). Domain routes are never reached without one. */
  ownerId: string;
  /** Set for agent and API-key calls: calendar changes are saved but nobody is mailed. */
  suppressInvites?: boolean;
  /**
   * Host hook for a new event with other attendees. When set, the calendar leaves delivery to it; the
   * returned fields are added to the 201 response.
   */
  onEventCreated?: (created: {
    calendarOwnerId: string;
    event: CalendarEvent;
    ics: string;
    recipients: string[];
  }) => Promise<Record<string, unknown>>;
  req: IncomingMessage;
  res: ServerResponse;
  /** Parses the body as a JSON object (400 INVALID_BODY otherwise). Default limit 2 MiB. */
  readJson(maxBytes?: number): Promise<Record<string, unknown>>;
  /** JSON response with the server's security headers. */
  sendJson(status: number, payload: unknown, extraHeaders?: Record<string, string>): void;
  /** Raw response (binary downloads, ICS, vCard). Security headers are added by the server. */
  sendRaw(status: number, body: Buffer | string, headers: Record<string, string>): void;
}

export interface DomainRoutes {
  /** Returns true when the request was handled. Must not write to res when returning false. */
  handle(ctx: RouteContext): Promise<boolean>;
  close(): void;
}

/** Decodes one URL path segment; malformed escapes become a 400. */
export function decodeSegment(segment: string | undefined): string {
  try {
    return decodeURIComponent(segment ?? '');
  } catch {
    throw new RouteError('INVALID_PATH', 400, 'Malformed URL path segment');
  }
}

/**
 * Resolves the SQLite path for a domain store, next to the mail DB, like user-data.sqlite.
 * Returns ':memory:' when no on-disk DB is configured (tests, dev).
 */
export function domainDbPath(fileName: string, mailDbPath: string | undefined, dataDir: string | undefined, join: (...p: string[]) => string, dirname: (p: string) => string): string {
  const dir = dataDir?.trim();
  if (dir) return join(dir, fileName);
  if (mailDbPath && mailDbPath !== ':memory:') return join(dirname(mailDbPath), fileName);
  return ':memory:';
}
