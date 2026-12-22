import { ApiError, getThread, listAccounts } from '@/lib/api';
import { isValidEmail, MAX_ATTACHMENT_TOTAL_BYTES } from '@/lib/api-compose';
import { blobToBase64, fetchFileBlob, type FileItem } from '@/lib/api-files';
import type { ComposeAttachment } from '../ComposeModal';

/** The attachment exists only for the duration of an explicit reply action, never in chat state. */
export async function prepareReplyAttachment(file: FileItem, signal: AbortSignal): Promise<ComposeAttachment> {
  signal.throwIfAborted();
  if (file.hasContent !== true || !file.filename.trim()) {
    throw new ApiError('File content is unavailable.', 404, 'CONTENT_UNAVAILABLE');
  }
  if (file.sizeBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new ApiError('The file exceeds 20 MiB.', 413, 'ATTACHMENTS_TOO_LARGE');
  }
  const blob = await fetchFileBlob(file, true);
  signal.throwIfAborted();
  if (blob.size > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new ApiError('The file exceeds 20 MiB.', 413, 'ATTACHMENTS_TOO_LARGE');
  }
  if (!blob.size || (file.sizeBytes > 0 && file.sizeBytes !== blob.size)) {
    throw new ApiError('File content is incomplete.', 422, 'CONTENT_UNAVAILABLE');
  }
  const contentBase64 = await blobToBase64(blob);
  signal.throwIfAborted();
  if (!contentBase64) throw new ApiError('File content is unavailable.', 422, 'CONTENT_UNAVAILABLE');
  return { filename: file.filename, contentType: file.contentType || 'application/octet-stream', sizeBytes: blob.size, contentBase64 };
}

/** For explicit REST save only. The primary composer path uses MailApp's reply handoff. */
export async function loadReplyHeaders(threadId: string, accountId?: string) {
  const [thread, accounts] = await Promise.all([getThread(threadId), listAccounts()]);
  const last = accountId
    ? thread?.messages.findLast((message) => message.accountId === accountId)
    : thread?.messages.at(-1);
  if (!thread || thread.threadId !== threadId || !last?.messageId?.trim() ||
      (accountId && !thread.accountIds.includes(accountId))) {
    throw new ApiError('Open the original thread and try again.', 409, 'REPLY_UNAVAILABLE');
  }
  const own = new Set(accounts.map((account) => account.email.trim().toLowerCase()));
  const fromSelf = own.has(last.from.address.trim().toLowerCase());
  const others = fromSelf ? last.to.map((r) => r.address).filter((s) => s && !own.has(s.trim().toLowerCase())) : [];
  const replyTo = (last.replyTo ?? []).map((r) => r.address).filter(Boolean);
  const to = others.length ? [...new Set(others)] : replyTo.length ? replyTo : [last.from.address];
  if (to.some((address) => !isValidEmail(address))) {
    throw new ApiError('Review recipients in the reply composer.', 409, 'REPLY_UNAVAILABLE');
  }
  return {
    threadId, accountId: accountId ?? accounts.find((a) => a.accountId === last.accountId)?.accountId,
    to, subject: /^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject || '(no subject)'}`,
    inReplyTo: last.messageId, references: [...(last.references ?? []), last.messageId],
  };
}
