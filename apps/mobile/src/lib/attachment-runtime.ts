/**
 * QuantMail Mobile - runs an attachment open plan (see attachment-open.ts for the pure part).
 * The session token only travels in the Authorization header, never in a URL.
 */

import { Platform } from 'react-native';
import { fileContentSource } from './api-files';
import {
  AttachmentOpenError,
  attachmentRowAction,
  classifyHttpStatus,
  fileIdFor,
  filesRouteServes,
  httpUrlOf,
  inlineBase64Of,
  isViewerImage,
  planAttachmentOpen,
  runAttachmentPlan,
  safeFileName,
  type AttachmentLike,
  type OpenOutcome,
  type RowAction,
} from './attachment-open';
import { nativeAttachmentRuntime } from './attachment-native';
import { openExternalUrl } from './mail-utils';

const DOWNLOAD_TIMEOUT_MS = 60_000;

export interface OpenAttachmentArgs {
  messageId: string | undefined | null;
  /** Folder of the message. Trash and Spam are not served by /v1/files, so no authenticated step is planned there. */
  folder?: string | null;
  attachment: AttachmentLike & { filename?: string; contentType?: string };
  /** Opens the in-app FileViewer for an authenticated image preview. */
  openViewer: (fileId: string) => void;
}

async function fetchContentBlob(fileId: string): Promise<Blob> {
  const { uri, headers } = await fileContentSource(fileId);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS) : null;
  try {
    const res = await fetch(uri, { headers, ...(controller ? { signal: controller.signal } : {}) });
    if (!res.ok) {
      throw new AttachmentOpenError(classifyHttpStatus(res.status), `Download failed (${res.status})`, res.status);
    }
    return await res.blob();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function base64ToBlob(base64: string, contentType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: contentType || 'application/octet-stream' });
}

/** Browser delivery. A download attribute is the one route popup blockers do not stop after an await. */
function deliverBlobOnWeb(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || !('createObjectURL' in URL)) {
    throw new AttachmentOpenError('unsupported', 'This browser cannot save attachments');
  }
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

/** What the row button does for this attachment on this device (label and explanation). */
export function rowActionFor(
  messageId: string | undefined | null,
  attachment: AttachmentLike,
  folder?: string | null,
): RowAction {
  return attachmentRowAction({
    platform: Platform.OS === 'web' ? 'web' : 'native',
    fileId: fileIdFor(messageId, attachment),
    image: isViewerImage(attachment),
    hasInline: inlineBase64Of(attachment) !== null,
    hasUrl: httpUrlOf(attachment) !== null,
    nativeShareAvailable: nativeAttachmentRuntime.available,
    folderServes: filesRouteServes(folder),
  });
}

export async function openAttachmentWithFallback(args: OpenAttachmentArgs): Promise<OpenOutcome> {
  const { attachment } = args;
  const fileId = filesRouteServes(args.folder) ? fileIdFor(args.messageId, attachment) : null;
  const inline = inlineBase64Of(attachment);
  const url = httpUrlOf(attachment);
  const filename = safeFileName(attachment.filename);
  const contentType = typeof attachment.contentType === 'string' ? attachment.contentType : 'application/octet-stream';
  const platform = Platform.OS === 'web' ? 'web' : 'native';

  const steps = planAttachmentOpen({
    platform,
    fileId,
    image: isViewerImage(attachment),
    hasInline: inline !== null,
    url,
    nativeShareAvailable: nativeAttachmentRuntime.available,
  });

  return runAttachmentPlan(steps, {
    viewer: async () => {
      if (!fileId) throw new AttachmentOpenError('missing', 'No file id');
      args.openViewer(fileId);
    },
    'web-download': async () => {
      if (!fileId) throw new AttachmentOpenError('missing', 'No file id');
      deliverBlobOnWeb(await fetchContentBlob(fileId), filename);
    },
    'inline-web': async () => {
      if (!inline) throw new AttachmentOpenError('missing', 'No inline content');
      deliverBlobOnWeb(base64ToBlob(inline, contentType), filename);
    },
    'native-share': async () => {
      if (!fileId) throw new AttachmentOpenError('missing', 'No file id');
      const download = await fileContentSource(fileId);
      await nativeAttachmentRuntime.saveAndShare({
        filename,
        contentType,
        download: { uri: download.uri, headers: (download.headers ?? {}) as Record<string, string> },
      });
    },
    'inline-share': async () => {
      if (!inline) throw new AttachmentOpenError('missing', 'No inline content');
      await nativeAttachmentRuntime.saveAndShare({ filename, contentType, base64: inline });
    },
    url: async () => {
      if (!url) throw new AttachmentOpenError('blocked', 'No http(s) URL');
      if (!(await openExternalUrl(url))) throw new AttachmentOpenError('blocked', 'The link could not be opened');
    },
  });
}
