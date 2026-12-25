/**
 * Shared presentation helpers for the Files module (Attachments and My Drive views).
 */
import { File as FileIcon, FileArchive, FileImage, FileSpreadsheet, FileText, Presentation } from 'lucide-react';
import type { ReactElement } from 'react';
import type { FileKind } from '@/lib/api-files';

export function kindIcon(kind: FileKind, size = 18): ReactElement {
  switch (kind) {
    case 'image':
      return <FileImage size={size} />;
    case 'pdf':
      return <FileText size={size} />;
    case 'document':
      return <FileText size={size} />;
    case 'spreadsheet':
      return <FileSpreadsheet size={size} />;
    case 'presentation':
      return <Presentation size={size} />;
    case 'archive':
      return <FileArchive size={size} />;
    default:
      return <FileIcon size={size} />;
  }
}

export function formatFileDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(
    undefined,
    sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' },
  );
}
