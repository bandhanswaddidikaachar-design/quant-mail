/**
 * QuantMail Mobile - attachment open/download planning.
 * Pure helpers (no React Native or network imports) so vitest can load them.
 *
 * Server contract (src/files-routes.ts):
 *  - GET /v1/files/:id/content streams the bytes with an Authorization: Bearer header only;
 *  - :id is base64url(`${messageId}\n${attachmentId}`) (encodeFileId);
 *  - 401 = session, 403 = no access, 404 = unknown file or CONTENT_UNAVAILABLE (bytes not stored).
 */

export type AttachmentFailureKind =
  | 'auth'
  | 'forbidden'
  | 'missing'
  | 'network'
  | 'timeout'
  | 'unsupported'
  | 'blocked'
  | 'other';

export class AttachmentOpenError extends Error {
  readonly kind: AttachmentFailureKind;
  readonly status?: number;

  constructor(kind: AttachmentFailureKind, message: string, status?: number) {
    super(message);
    this.name = 'AttachmentOpenError';
    this.kind = kind;
    if (status !== undefined) this.status = status;
  }
}

export function classifyHttpStatus(status: number): AttachmentFailureKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404 || status === 410) return 'missing';
  if (status === 408 || status === 504) return 'timeout';
  return 'other';
}

export function toAttachmentError(cause: unknown): AttachmentOpenError {
  if (cause instanceof AttachmentOpenError) return cause;
  const name = (cause as { name?: unknown } | null)?.name;
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  if (name === 'AbortError' || name === 'TimeoutError') return new AttachmentOpenError('timeout', message || 'Timed out');
  if (name === 'TypeError' || /network request failed|failed to fetch|load failed|offline|connection/i.test(message)) {
    return new AttachmentOpenError('network', message || 'Network error');
  }
  return new AttachmentOpenError('other', message || 'Unexpected error');
}

export function failureTitle(kind: AttachmentFailureKind): string {
  switch (kind) {
    case 'auth':
      return 'Session expired';
    case 'forbidden':
      return 'Access denied';
    case 'missing':
    case 'unsupported':
      return 'Attachment unavailable';
    case 'blocked':
      return 'Attachment blocked';
    case 'network':
    case 'timeout':
      return 'Download failed';
    default:
      return 'Could not open attachment';
  }
}

export function failureMessage(error: AttachmentOpenError, filename: string): string {
  const name = filename || 'this attachment';
  switch (error.kind) {
    case 'auth':
      return `Sign in again to open ${name}.`;
    case 'forbidden':
      return `You do not have access to ${name}.`;
    case 'missing':
      return `${name} has no downloadable content on the server.`;
    case 'network':
      return 'Could not reach the server. Check your connection and try again.';
    case 'timeout':
      return `Downloading ${name} timed out. Try again on a better connection.`;
    case 'unsupported':
      return `This build cannot open ${name} directly. View the file details, or open the message on the web.`;
    case 'blocked':
      return 'Only http and https attachment links can be opened.';
    default:
      return error.message || `Could not open ${name}.`;
  }
}

// ---------------------------------------------------------------------------
// File id (same bytes as encodeFileId in src/files-routes.ts)
// ---------------------------------------------------------------------------

export function utf8Bytes(text: string): number[] {
  const out: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return out;
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function base64UrlEncode(bytes: number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const triple = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += B64URL.charAt((triple >> 18) & 63) + B64URL.charAt((triple >> 12) & 63);
    if (b !== undefined) out += B64URL.charAt((triple >> 6) & 63);
    if (c !== undefined) out += B64URL.charAt(triple & 63);
  }
  return out;
}

export function encodeFileId(messageId: string, attachmentId: string): string {
  return base64UrlEncode(utf8Bytes(`${messageId}\n${attachmentId}`));
}

// ---------------------------------------------------------------------------
// Attachment facts
// ---------------------------------------------------------------------------

/** The thread payload carries more than the typed MessageAttachment (id, contentBase64). */
export interface AttachmentLike {
  id?: unknown;
  filename?: unknown;
  contentType?: unknown;
  url?: unknown;
  contentBase64?: unknown;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function fileIdFor(messageId: unknown, attachment: AttachmentLike): string | null {
  const message = nonEmpty(messageId);
  const part = nonEmpty(attachment.id);
  if (!message || !part) return null;
  return encodeFileId(message, part);
}

export function inlineBase64Of(attachment: AttachmentLike): string | null {
  const value = attachment.contentBase64;
  return typeof value === 'string' && value.replace(/\s+/g, '').length > 0 ? value.replace(/\s+/g, '') : null;
}

/** Absolute http(s) URL only; relative or other schemes are never opened. */
export function httpUrlOf(attachment: AttachmentLike): string | null {
  const url = nonEmpty(attachment.url);
  return url && /^https?:\/\/[^\s]+$/i.test(url) ? url : null;
}

const VIEWER_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp']);
const VIEWER_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

/** True when the in-app FileViewer can draw it (the server serves svg/tiff as octet-stream, so those are excluded). */
export function isViewerImage(attachment: AttachmentLike): boolean {
  const type = (nonEmpty(attachment.contentType) ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
  if (VIEWER_IMAGE_TYPES.has(type)) return true;
  if (type === '' || type === 'application/octet-stream') {
    return VIEWER_IMAGE_EXT.has(extensionOf(nonEmpty(attachment.filename) ?? ''));
  }
  return false;
}

/** File name that is safe to hand to a file system or a download attribute. */
export function safeFileName(name: unknown, fallback = 'attachment'): string {
  const raw = typeof name === 'string' ? name : '';
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]+/g, '_').replace(/^[.\s]+|[\s]+$/g, '');
  if (!cleaned) return fallback;
  if (cleaned.length <= 120) return cleaned;
  const ext = extensionOf(cleaned);
  const keep = ext && ext.length <= 10 ? `.${ext}` : '';
  return `${cleaned.slice(0, 120 - keep.length)}${keep}`;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/**
 * viewer:        in-app FileViewer (authenticated image preview) - native images
 * web-download:  authenticated fetch -> blob -> browser download - web
 * native-share:  authenticated download to the cache dir -> OS share/open sheet (needs the optional native runtime)
 * inline-web:    contentBase64 already in the thread payload -> blob download - web
 * inline-share:  contentBase64 -> cache file -> share sheet (needs the optional native runtime)
 * url:           absolute http(s) attachment URL handed to the OS
 */
export type AttachmentStep = 'viewer' | 'web-download' | 'native-share' | 'inline-web' | 'inline-share' | 'url';

export interface PlanInput {
  platform: 'web' | 'native';
  fileId: string | null;
  image: boolean;
  hasInline: boolean;
  url: string | null;
  nativeShareAvailable: boolean;
}

/** Ordered fallback chain: authenticated download -> inline bytes -> plain URL. */
export function planAttachmentOpen(input: PlanInput): AttachmentStep[] {
  const steps: AttachmentStep[] = [];
  if (input.platform === 'web') {
    if (input.fileId) steps.push('web-download');
    if (input.hasInline) steps.push('inline-web');
  } else {
    // Without the share runtime only images (and files with a plain http(s) link) can be handed off. Any other
    // attachment ends in the in-app viewer, which shows its details and an explicit "no preview" state.
    if (input.fileId && input.image) steps.push('viewer');
    if (input.fileId && input.nativeShareAvailable) steps.push('native-share');
    if (input.hasInline && input.nativeShareAvailable) steps.push('inline-share');
    if (input.url) steps.push('url');
    if (input.fileId && !input.image && !input.nativeShareAvailable) steps.push('viewer');
    return steps;
  }
  if (input.url) steps.push('url');
  return steps;
}

/** GET /v1/files excludes mail in Trash and Spam (src/files-routes.ts EXCLUDED_FOLDERS), so its content route 404s there. */
export function filesRouteServes(folder: unknown): boolean {
  const name = typeof folder === 'string' ? folder.toUpperCase() : '';
  return name !== 'TRASH' && name !== 'SPAM';
}

export interface RowAction {
  label: 'OPEN' | 'DETAILS' | 'UNAVAILABLE';
  /** Short explanation shown under the file name when OPEN cannot hand the file to another app. */
  hint?: string;
  /** True when no source can open the attachment at all: the button is disabled. */
  disabled?: boolean;
}

export const HINT_NO_PREVIEW = 'No preview on mobile yet. Open it on the web to view the file.';
export const HINT_TRASH_SPAM = 'Attachments in Trash and Spam cannot be opened. Move the message to Inbox first.';
export const HINT_NO_CONTENT = 'This attachment has no downloadable content.';

/**
 * What the attachment row button does on this device, so the label never promises more than it delivers.
 * `folderServes` is false for Trash/Spam: the authenticated route is not available there.
 */
export function attachmentRowAction(input: {
  platform: 'web' | 'native';
  fileId: string | null;
  image: boolean;
  hasInline: boolean;
  hasUrl: boolean;
  nativeShareAvailable: boolean;
  folderServes: boolean;
}): RowAction {
  const steps = planAttachmentOpen({
    platform: input.platform,
    fileId: input.folderServes ? input.fileId : null,
    image: input.image,
    hasInline: input.hasInline,
    url: input.hasUrl ? 'url' : null,
    nativeShareAvailable: input.nativeShareAvailable,
  });
  if (steps.length === 0) {
    return { label: 'UNAVAILABLE', disabled: true, hint: input.folderServes ? HINT_NO_CONTENT : HINT_TRASH_SPAM };
  }
  if (input.platform === 'native' && !input.image && !input.nativeShareAvailable && !input.hasUrl) {
    return { label: 'DETAILS', hint: HINT_NO_PREVIEW };
  }
  return { label: 'OPEN' };
}

export type StepHandlers = Partial<Record<AttachmentStep, () => Promise<void>>>;

export type OpenOutcome =
  | { ok: true; step: AttachmentStep }
  | { ok: false; error: AttachmentOpenError; attempted: AttachmentStep[] };

/** Auth and permission failures end the chain: a weaker source would only hide the real problem. */
const TERMINAL: ReadonlySet<AttachmentFailureKind> = new Set(['auth', 'forbidden']);

export async function runAttachmentPlan(steps: AttachmentStep[], handlers: StepHandlers): Promise<OpenOutcome> {
  const attempted: AttachmentStep[] = [];
  let last: AttachmentOpenError | null = null;
  for (const step of steps) {
    const handler = handlers[step];
    if (!handler) continue;
    attempted.push(step);
    try {
      await handler();
      return { ok: true, step };
    } catch (cause) {
      const error = toAttachmentError(cause);
      last = error;
      if (TERMINAL.has(error.kind)) return { ok: false, error, attempted };
    }
  }
  return {
    ok: false,
    error: last ?? new AttachmentOpenError('unsupported', 'No way to open this attachment on this device'),
    attempted,
  };
}
