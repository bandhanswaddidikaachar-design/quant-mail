import { AttachmentError, MAX_ATTACHMENT_BYTES } from '../../lib/compose-drafts';
import type { ThemeColors } from '../../theme/ThemeProvider';
import { colors as defaultColors } from '../../theme/colors';

export { MAX_ATTACHMENT_BYTES } from '../../lib/compose-drafts';
export type { StagedAttachment } from '../../lib/compose-drafts';

export async function readUriAsBase64(
  uri: string,
  remote?: { headers: Record<string, string>; remaining: number; signal: AbortSignal },
): Promise<string> {
  if (remote && !remote.headers.Authorization) throw new AttachmentError('Sign in again to download the file.');
  const response = await fetch(uri, remote ? { headers: remote.headers, signal: remote.signal, redirect: 'error' } : undefined);
  if (remote && (response.status !== 200 || response.redirected)) throw new AttachmentError('Could not download the file.');
  const limit = remote?.remaining ?? MAX_ATTACHMENT_BYTES;
  if (remote && Number(response.headers.get('Content-Length')) > limit) {
    throw new AttachmentError('Attachments are limited to 20 MiB in total.');
  }
  const blob = await response.blob();
  if (!blob.size) throw new AttachmentError('The selected file is empty.');
  if (blob.size > limit) throw new AttachmentError('Attachments are limited to 20 MiB in total.');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.onloadend = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('Could not read the selected file.'));
        return;
      }
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(blob);
  });
}

export interface FileBadge {
  label: string;
  color: string;
}

export function fileBadgeOf(filename: string, colors: ThemeColors = defaultColors): FileBadge {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  if (ext === 'pdf') return { label: 'PDF', color: colors.danger };
  if (['doc', 'docx', 'rtf', 'txt', 'md'].includes(ext)) return { label: ext.toUpperCase().slice(0, 4), color: colors.info };
  if (['xls', 'xlsx', 'csv'].includes(ext)) return { label: ext.toUpperCase().slice(0, 4), color: colors.success };
  if (['ppt', 'pptx', 'key'].includes(ext)) return { label: ext.toUpperCase().slice(0, 4), color: colors.secondaryAccent };
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic'].includes(ext)) return { label: 'IMG', color: colors.muted };
  if (['zip', 'rar', '7z', 'gz'].includes(ext)) return { label: 'ZIP', color: colors.muted };
  return { label: ext ? ext.toUpperCase().slice(0, 4) : 'FILE', color: colors.muted };
}
