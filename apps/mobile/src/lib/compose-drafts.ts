import type { Draft } from '../types';

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export interface ComposeAttachmentInput {
  filename: string;
  contentType: string;
  contentBase64: string;
}

export interface StagedAttachment extends ComposeAttachmentInput {
  id: string;
  sizeBytes: number;
  /** A file explicitly selected for a Quanty reply cannot silently disappear. */
  required?: boolean;
}

export interface ComposeDraft extends Draft {
  attachments?: StagedAttachment[];
}

export interface DraftInput {
  accountId?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  attachments?: ComposeAttachmentInput[];
}

export class AttachmentError extends Error {}

function checkTotal(bytes: number): void {
  if (bytes > MAX_ATTACHMENT_BYTES) throw new AttachmentError('Attachments are limited to 20 MiB in total.');
}

/** Count decoded bytes, including padding, rather than trusting provider or picker sizes. */
export function stageAttachment(id: string, input: unknown, used: number): StagedAttachment {
  const item = input as Partial<StagedAttachment> | null;
  const filename = typeof item?.filename === 'string' ? item.filename.trim() : '';
  const data = typeof item?.contentBase64 === 'string' ? item.contentBase64.replace(/\s+/g, '') : '';
  if (!filename || !data || data.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) {
    throw new AttachmentError('An attachment is missing or could not be read. No message was sent.');
  }
  const sizeBytes = data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  checkTotal(used + sizeBytes);
  if (typeof item?.sizeBytes === 'number' && item.sizeBytes > 0 && sizeBytes !== item.sizeBytes) {
    throw new AttachmentError('Incomplete attachment. Try again.');
  }
  const contentType = typeof item?.contentType === 'string' ? item.contentType.trim() : '';
  return { id, filename, contentType: contentType || 'application/octet-stream', contentBase64: data, sizeBytes };
}

interface FileMetadata {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  hasContent: boolean;
}

/** Stage atomically: a failed or truncated download must never produce a partial reply. */
export async function stageReplyFiles(
  existing: StagedAttachment[], ids: string[], getFile: (id: string) => Promise<FileMetadata>,
  download: (id: string, remaining: number) => Promise<string>,
): Promise<StagedAttachment[]> {
  const staged = [...existing];
  let used = staged.reduce((sum, item) => sum + item.sizeBytes, 0);
  checkTotal(used);
  if (new Set(ids).size !== ids.length || ids.some((id) => !id.trim() || id !== id.trim())) {
    throw new AttachmentError('Choose the files again from Quanty.');
  }
  for (const id of ids) {
    const file = await getFile(id);
    if (file?.id !== id || file.hasContent !== true || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0) {
      throw new AttachmentError('This file is no longer available. Choose a different file in Quanty.');
    }
    checkTotal(used + file.sizeBytes);
    const contentBase64 = await download(id, MAX_ATTACHMENT_BYTES - used);
    const item = stageAttachment(`file:${id}`, { ...file, contentBase64 }, used);
    staged.push({ ...item, required: true });
    used += item.sizeBytes;
  }
  return staged;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
}

export function normalizeDraft(res: unknown): ComposeDraft | null {
  if (!res || typeof res !== 'object') return null;
  const outer = res as Record<string, unknown>;
  const obj = (outer.draft && typeof outer.draft === 'object' ? outer.draft : outer) as Record<string, unknown>;
  const draftId = str(obj.draftId) ?? str(obj.id);
  if (!draftId?.trim() || draftId !== draftId.trim()) return null;
  let attachments: StagedAttachment[] | undefined;
  if (obj.attachments != null) {
    if (!Array.isArray(obj.attachments)) throw new AttachmentError('Could not read the draft attachments.');
    let used = 0;
    attachments = obj.attachments.map((item, index) => {
      const staged = stageAttachment(`draft:${index}`, item, used);
      used += staged.sizeBytes;
      return staged;
    });
  }
  const now = new Date().toISOString();
  return {
    draftId,
    ownerId: str(obj.ownerId) ?? '',
    accountId: str(obj.accountId) ?? '',
    from: str(obj.from) ?? '',
    to: strList(obj.to),
    cc: strList(obj.cc),
    bcc: strList(obj.bcc),
    subject: str(obj.subject) ?? '',
    body: str(obj.body) ?? '',
    htmlBody: str(obj.htmlBody),
    inReplyTo: str(obj.inReplyTo),
    references: strList(obj.references),
    threadId: str(obj.threadId),
    ...(attachments ? { attachments } : {}),
    createdAt: str(obj.createdAt) ?? now,
    updatedAt: str(obj.updatedAt) ?? now,
  };
}

export function attachmentPayload(staged: StagedAttachment[], requiredIds: readonly string[] = []): ComposeAttachmentInput[] {
  if (requiredIds.some((id) => !staged.some((item) => item.required && item.id === `file:${id}`)) ||
      staged.some((item) => !item.contentBase64 || item.sizeBytes <= 0)) {
    throw new AttachmentError('A required attachment is missing. Choose the file again.');
  }
  checkTotal(staged.reduce((total, item) => total + item.sizeBytes, 0));
  return staged.map(({ filename, contentType, contentBase64 }) => ({ filename, contentType, contentBase64 }));
}

interface DraftWriter {
  createDraft(input: DraftInput): Promise<ComposeDraft>;
  updateDraft(id: string, input: DraftInput): Promise<ComposeDraft>;
  onCreated(id: string): void;
}

/** An omitted attachment field retains the server copy; [] explicitly removes every attachment. */
export async function saveComposeDraft(
  id: string | null, input: DraftInput, writer: DraftWriter, expectedFiles = input.attachments,
): Promise<string> {
  let saved: ComposeDraft;
  if (id) {
    saved = await writer.updateDraft(id, input);
  } else {
    saved = await writer.createDraft(input);
    id = saved.draftId;
    if (!id?.trim()) throw new Error('Could not confirm the saved draft.');
    // Pin before the corrective PATCH: older POST routes omit attachments. Even if the
    // PATCH fails, subsequent saves must update this draft rather than create duplicates.
    writer.onCreated(id);
    if (input.attachments?.length && !saved.attachments?.length) saved = await writer.updateDraft(id, input);
  }
  // A text-only PATCH omits the bytes, but the returned draft must still contain them.
  const files = saved.attachments ?? [];
  const filesChanged = expectedFiles && (expectedFiles.length !== files.length || expectedFiles.some((file, i) =>
    files[i]?.filename !== file.filename.trim() || files[i]?.contentType !== file.contentType ||
    files[i]?.contentBase64 !== file.contentBase64));
  if (saved.draftId !== id || filesChanged || (input.accountId && saved.accountId !== input.accountId) ||
      (input.threadId && saved.threadId !== input.threadId) || (input.inReplyTo && saved.inReplyTo !== input.inReplyTo) ||
      input.references?.some((ref, i) => saved.references[i] !== ref)) {
    throw new Error('Could not verify the saved draft or attachments. Check Drafts before leaving.');
  }
  return id;
}
