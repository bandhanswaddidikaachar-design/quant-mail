/**
 * Files REST routes: /v1/files/* (attachments across the caller's mail).
 * Owned by the people/files backend workstream.
 * Contract: $TEMP/kilo/qm-engines-contract.md section "Files".
 *
 * Built only from the public SmartInboxEngine API (listThreads). Nothing is persisted here.
 */
import { RouteError, badRequest, decodeSegment, notFound, type DomainRoutes, type RouteContext } from './route-context.js';
import type { MailAttachment, SmartInboxEngine, StoredMailMessage } from './smart-inbox.js';

export interface FilesRoutesOptions {
  inbox: SmartInboxEngine;
  /** Loads persisted threads into the inbox before reading (server's ensureThreadLoaded). */
  ensureOwnerLoaded?: (ownerId: string) => void;
}

export const FILE_KINDS = ['image', 'pdf', 'document', 'spreadsheet', 'presentation', 'archive', 'other'] as const;
export type FileKind = (typeof FILE_KINDS)[number];
const DIRECTIONS = ['received', 'sent'] as const;
const SORTS = ['date', 'name', 'size'] as const;
const ORDERS = ['desc', 'asc'] as const;

export interface FileItem {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  kind: FileKind;
  threadId: string;
  messageId: string;
  subject: string;
  from: { name?: string; address: string };
  date: string;
  direction: 'received' | 'sent';
  hasContent: boolean;
}

interface FileEntry {
  item: FileItem;
  attachment: MailAttachment;
}

const EXCLUDED_FOLDERS = new Set(['TRASH', 'SPAM']);
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf']);

/** Content types that are safe to echo back. Everything else (html, svg, xml, js...) is served as octet-stream. */
const SAFE_TYPES = new Set([
  ...INLINE_TYPES,
  'image/bmp',
  'image/tiff',
  'text/plain',
  'text/csv',
  'application/zip',
  'application/gzip',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/msword',
  'application/rtf',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'video/mp4',
  'video/webm',
]);

const EXT_KIND: Record<string, FileKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image', svg: 'image', heic: 'image', tif: 'image', tiff: 'image',
  pdf: 'pdf',
  doc: 'document', docx: 'document', odt: 'document', rtf: 'document', txt: 'document', md: 'document', pages: 'document',
  xls: 'spreadsheet', xlsx: 'spreadsheet', ods: 'spreadsheet', csv: 'spreadsheet', tsv: 'spreadsheet', numbers: 'spreadsheet',
  ppt: 'presentation', pptx: 'presentation', odp: 'presentation', key: 'presentation',
  zip: 'archive', gz: 'archive', tgz: 'archive', tar: 'archive', rar: 'archive', '7z': 'archive',
};

const baseType = (contentType: string): string => (contentType.split(';')[0] ?? '').trim().toLowerCase();

export function classifyFile(filename: string, contentType: string): FileKind {
  const type = baseType(contentType);
  if (type.startsWith('image/')) return 'image';
  if (type === 'application/pdf') return 'pdf';
  if (type === 'text/csv' || type.includes('spreadsheet') || type === 'application/vnd.ms-excel') return 'spreadsheet';
  if (type.includes('presentation') || type === 'application/vnd.ms-powerpoint') return 'presentation';
  if (
    type === 'application/zip' || type === 'application/gzip' || type === 'application/x-tar' ||
    type === 'application/x-7z-compressed' || type.includes('rar')
  ) {
    return 'archive';
  }
  if (type.includes('wordprocessing') || type === 'application/msword' || type === 'application/rtf' || type === 'text/plain' || type.includes('opendocument.text')) {
    return 'document';
  }
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  return EXT_KIND[ext] ?? 'other';
}

export function encodeFileId(messageId: string, attachmentId: string): string {
  return Buffer.from(`${messageId}\n${attachmentId}`, 'utf8').toString('base64url');
}

function decodeFileId(id: string): { messageId: string; attachmentId: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(id) || id.length > 1024) return null;
  const text = Buffer.from(id, 'base64url').toString('utf8');
  const nl = text.indexOf('\n');
  if (nl <= 0 || nl === text.length - 1) return null;
  return { messageId: text.slice(0, nl), attachmentId: text.slice(nl + 1) };
}

function hasContent(att: MailAttachment): boolean {
  return typeof att.contentBase64 === 'string' && att.contentBase64.length > 0;
}

function toEntry(threadId: string, subject: string, message: StoredMailMessage, att: MailAttachment): FileEntry {
  const from: FileItem['from'] = { address: message.from.address };
  if (message.from.name) from.name = message.from.name;
  return {
    attachment: att,
    item: {
      id: encodeFileId(message.id, att.id),
      filename: att.filename,
      contentType: att.contentType,
      sizeBytes: att.sizeBytes,
      kind: classifyFile(att.filename, att.contentType),
      threadId,
      messageId: message.id,
      subject: message.subject || subject,
      from,
      date: message.date,
      direction: message.folder === 'SENT' ? 'sent' : 'received',
      hasContent: hasContent(att),
    },
  };
}

function parseEnum<T extends string>(raw: string | null, allowed: readonly T[], name: string): T | undefined {
  if (raw === null || raw === '') return undefined;
  if (!(allowed as readonly string[]).includes(raw)) throw badRequest(`${name} must be one of: ${allowed.join(', ')}`);
  return raw as T;
}

function parseNonNegInt(raw: string | null, name: string, fallback: number, min: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw badRequest(`${name} must be a non-negative integer`);
  const n = Number(raw);
  if (n < min) throw badRequest(`${name} must be at least ${min}`);
  return Math.min(n, max);
}

/** Printable ASCII fallback for the plain `filename=` parameter. */
function asciiFallback(name: string): string {
  const cleaned = name.replace(/[/\\]/g, '_').replace(/[^\x20-\x7e]/g, '_').replace(/["%;]/g, '_').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 150) : 'file';
}

function rfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function contentDisposition(filename: string, inline: boolean): string {
  // Strip control characters and path separators before encoding; header injection must be impossible.
  const safe = filename.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[/\\]/g, '_').slice(0, 255) || 'file';
  return `${inline ? 'inline' : 'attachment'}; filename="${asciiFallback(safe)}"; filename*=UTF-8''${rfc5987(safe)}`;
}

export interface ListFilesOptions {
  q?: string;
  kind?: FileKind;
  direction?: 'received' | 'sent';
  limit?: number;
}

export interface FilesRoutes extends DomainRoutes {
  listFiles(ownerId: string, opts?: ListFilesOptions): { files: FileItem[]; total: number };
}

export function createFilesRoutes(options: FilesRoutesOptions): FilesRoutes {
  const { inbox, ensureOwnerLoaded } = options;

  /** All attachments across the owner's non-Trash/Spam mail. */
  const collect = (ownerId: string): FileEntry[] => {
    ensureOwnerLoaded?.(ownerId);
    const threads = inbox.listThreads(ownerId, { hasAttachments: true });
    const out: FileEntry[] = [];
    for (const thread of threads) {
      if (EXCLUDED_FOLDERS.has(thread.folder)) continue;
      for (const message of thread.messages) {
        if (EXCLUDED_FOLDERS.has(message.folder)) continue;
        for (const att of message.attachments ?? []) {
          out.push(toEntry(thread.threadId, thread.subject, message, att));
        }
      }
    }
    return out;
  };

  const findEntry = (ownerId: string, id: string): FileEntry => {
    const decoded = decodeFileId(id);
    if (!decoded) throw notFound('File not found', 'FILE_NOT_FOUND');
    const entry = collect(ownerId).find((e) => e.item.messageId === decoded.messageId && e.attachment.id === decoded.attachmentId);
    if (!entry) throw notFound('File not found', 'FILE_NOT_FOUND');
    return entry;
  };

  const list = (ctx: RouteContext): void => {
    const q = (ctx.query.get('q') ?? '').trim().toLowerCase();
    const kind = parseEnum(ctx.query.get('kind'), FILE_KINDS, 'kind');
    const direction = parseEnum(ctx.query.get('direction'), DIRECTIONS, 'direction');
    const sort = parseEnum(ctx.query.get('sort'), SORTS, 'sort') ?? 'date';
    const order = parseEnum(ctx.query.get('order'), ORDERS, 'order') ?? 'desc';
    const limit = parseNonNegInt(ctx.query.get('limit'), 'limit', 50, 1, 200);
    const offset = parseNonNegInt(ctx.query.get('offset'), 'offset', 0, 0, Number.MAX_SAFE_INTEGER);

    let items = collect(ctx.ownerId).map((e) => e.item);
    if (kind) items = items.filter((i) => i.kind === kind);
    if (direction) items = items.filter((i) => i.direction === direction);
    if (q) {
      items = items.filter(
        (i) =>
          i.filename.toLowerCase().includes(q) ||
          i.subject.toLowerCase().includes(q) ||
          i.from.address.toLowerCase().includes(q) ||
          (i.from.name?.toLowerCase().includes(q) ?? false),
      );
    }
    const dir = order === 'asc' ? 1 : -1;
    items.sort((a, b) => {
      let cmp: number;
      if (sort === 'name') cmp = a.filename.toLowerCase().localeCompare(b.filename.toLowerCase());
      else if (sort === 'size') cmp = a.sizeBytes - b.sizeBytes;
      else cmp = Date.parse(a.date) - Date.parse(b.date);
      if (cmp === 0) cmp = a.id.localeCompare(b.id);
      return cmp * dir;
    });
    ctx.sendJson(200, { files: items.slice(offset, offset + limit), total: items.length });
  };

  const content = (ctx: RouteContext, id: string): void => {
    const entry = findEntry(ctx.ownerId, id);
    const b64 = entry.attachment.contentBase64;
    if (typeof b64 !== 'string' || b64.length === 0) {
      throw new RouteError('CONTENT_UNAVAILABLE', 404, 'Content is not available for this file');
    }
    const bytes = Buffer.from(b64, 'base64');
    const declared = baseType(entry.attachment.contentType);
    const type = SAFE_TYPES.has(declared) ? declared : 'application/octet-stream';
    const wantsDownload = ctx.query.get('download') === '1';
    const inline = !wantsDownload && INLINE_TYPES.has(type);
    ctx.sendRaw(200, bytes, {
      'Content-Type': type,
      'Content-Length': String(bytes.length),
      'Content-Disposition': contentDisposition(entry.attachment.filename, inline),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': 'private, no-store',
    });
  };

  return {
    async handle(ctx: RouteContext): Promise<boolean> {
      if (ctx.pathname !== '/v1/files' && !ctx.pathname.startsWith('/v1/files/')) return false;
      const segments = ctx.pathname.split('/').filter(Boolean).slice(2); // after v1, files
      if (ctx.method !== 'GET') throw new RouteError('METHOD_NOT_ALLOWED', 405, 'Method not allowed; use GET');

      if (segments.length === 0) {
        list(ctx);
        return true;
      }
      const id = decodeSegment(segments[0]);
      if (segments.length === 1) {
        ctx.sendJson(200, { file: findEntry(ctx.ownerId, id).item });
        return true;
      }
      if (segments.length === 2 && segments[1] === 'content') {
        content(ctx, id);
        return true;
      }
      throw notFound('Route not found', 'ROUTE_NOT_FOUND');
    },
    listFiles(ownerId: string, opts: ListFilesOptions = {}): { files: FileItem[]; total: number } {
      const q = (opts.q ?? '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
      let items = collect(ownerId).map((e) => e.item);
      if (opts.kind) items = items.filter((i) => i.kind === opts.kind);
      if (opts.direction) items = items.filter((i) => i.direction === opts.direction);
      if (q) {
        items = items.filter(
          (i) =>
            i.filename.toLowerCase().includes(q) ||
            i.subject.toLowerCase().includes(q) ||
            i.from.address.toLowerCase().includes(q) ||
            (i.from.name?.toLowerCase().includes(q) ?? false),
        );
      }
      items.sort((a, b) => {
        const cmp = Date.parse(b.date) - Date.parse(a.date);
        return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
      });
      return { files: items.slice(0, limit), total: items.length };
    },
    close(): void {},
  };
}
