/**
 * Files (attachments across mail) API helpers. Owned by the web people/files workstream.
 * Listing uses `request`; file bytes need the bearer token, so they are fetched as blobs.
 */
import { ApiError, apiBase, getSessionToken, request } from './api';

export type FileKind =
  | 'image'
  | 'pdf'
  | 'document'
  | 'spreadsheet'
  | 'presentation'
  | 'archive'
  | 'other';

export type FileDirection = 'received' | 'sent';
export type FileSort = 'date' | 'name' | 'size';
export type FileOrder = 'asc' | 'desc';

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
  direction: FileDirection;
  hasContent: boolean;
}

export interface ListFilesParams {
  q?: string;
  kind?: FileKind;
  direction?: FileDirection;
  sort?: FileSort;
  order?: FileOrder;
  limit?: number;
  offset?: number;
}

export interface FilesPage {
  files: FileItem[];
  total: number;
}

export const FILES_PAGE_SIZE = 50;

/** Content types the preview pane may render. Everything else is download-only. */
export type PreviewKind = 'image' | 'pdf' | 'text';

const PREVIEW_TYPES: Record<string, PreviewKind> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/gif': 'image',
  'image/webp': 'image',
  'application/pdf': 'pdf',
  'text/plain': 'text',
  'text/csv': 'text',
  'text/markdown': 'text',
  'text/calendar': 'text',
  'text/vcard': 'text',
  'application/json': 'text',
};

/** Text previews show at most this many bytes; the rest is download-only. */
export const TEXT_PREVIEW_MAX_BYTES = 200 * 1024;

export function previewKind(file: Pick<FileItem, 'contentType'>): PreviewKind | null {
  const type = file.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return PREVIEW_TYPES[type] ?? null;
}

export function filesErrorMessage(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.status === 404 && cause.code === 'CONTENT_UNAVAILABLE') {
      return 'The content of this file is not available.';
    }
    if (cause.status === 404 || cause.status === 501) {
      return 'This service is not available yet. Try again in a moment.';
    }
    if (cause.status === 0) return 'Cannot reach QuantMail. Check your connection.';
    return cause.message;
  }
  return cause instanceof Error ? cause.message : 'Something went wrong.';
}

export async function listFiles(params: ListFilesParams = {}): Promise<FilesPage> {
  const query = new URLSearchParams();
  if (params.q && params.q.trim()) query.set('q', params.q.trim());
  if (params.kind) query.set('kind', params.kind);
  if (params.direction) query.set('direction', params.direction);
  query.set('sort', params.sort ?? 'date');
  query.set('order', params.order ?? 'desc');
  query.set('limit', String(params.limit ?? FILES_PAGE_SIZE));
  query.set('offset', String(params.offset ?? 0));
  const data = await request<Partial<FilesPage>>(`/v1/files?${query.toString()}`);
  const files = data?.files ?? [];
  return { files, total: data?.total ?? files.length };
}

/** Resolve an exact file citation, including files outside the current search page. */
export async function getFile(id: string): Promise<FileItem> {
  const data = await request<{ file: FileItem }>(`/v1/files/${encodeURIComponent(id)}`);
  if (!id.trim() || data?.file?.id !== id) {
    throw new ApiError('File not available.', 404, 'FILE_NOT_FOUND');
  }
  return data.file;
}

/**
 * Fetches file bytes with auth. The blob type is forced to a known-safe preview type
 * or application/octet-stream, so a hostile content type can never render as HTML.
 */
export async function fetchFileBlob(file: FileItem, download = false): Promise<Blob> {
  const headers: Record<string, string> = {};
  const token = getSessionToken();
  if (token) headers['authorization'] = `Bearer ${token}`;
  const suffix = download ? '?download=1' : '';
  let response: Response;
  try {
    response = await fetch(`${apiBase()}/v1/files/${encodeURIComponent(file.id)}/content${suffix}`, {
      headers,
      cache: 'no-store',
    });
  } catch (cause) {
    throw new ApiError(cause instanceof Error ? cause.message : 'Network unreachable', 0, 'NETWORK_ERROR');
  }
  if (!response.ok) {
    let message = `Request failed with status ${response.status}`;
    let code = 'REQUEST_FAILED';
    try {
      const envelope = (await response.json()) as { error?: { code?: string; message?: string } };
      message = envelope.error?.message ?? message;
      code = envelope.error?.code ?? code;
    } catch {
      /* body was not JSON */
    }
    throw new ApiError(message, response.status, code);
  }
  const bytes = await response.arrayBuffer();
  const declared = file.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const type = PREVIEW_TYPES[declared] ? declared : 'application/octet-stream';
  return new Blob([bytes], { type });
}

export async function downloadFile(file: FileItem): Promise<void> {
  const blob = await fetchFileBlob(file, true);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = file.filename || 'download';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Same id the backend builds in files-routes `encodeFileId`: base64url of `messageId\nattachmentId`. */
export function attachmentFileId(messageId: string, attachmentId: string): string {
  const bytes = new TextEncoder().encode(`${messageId}\n${attachmentId}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Bytes of a mail attachment whose content was not included in the thread payload. */
export function fetchAttachmentBlob(
  messageId: string,
  attachment: { id: string; filename: string; contentType: string; sizeBytes: number },
  download = true,
): Promise<Blob> {
  return fetchFileBlob(
    {
      id: attachmentFileId(messageId, attachment.id),
      filename: attachment.filename,
      contentType: attachment.contentType,
      sizeBytes: attachment.sizeBytes,
      kind: 'other',
      threadId: '',
      messageId,
      subject: '',
      from: { address: '' },
      date: '',
      direction: 'received',
      hasContent: true,
    },
    download,
  );
}

export async function fetchAttachmentBase64(
  messageId: string,
  attachment: { id: string; filename: string; contentType: string; sizeBytes: number },
): Promise<string> {
  return blobToBase64(await fetchAttachmentBlob(messageId, attachment));
}

/** Base64 (no data: prefix) of a blob, for compose attachments. */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('Could not read the file.'));
        return;
      }
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(blob);
  });
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
