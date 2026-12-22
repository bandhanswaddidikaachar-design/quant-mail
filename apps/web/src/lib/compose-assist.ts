/**
 * Pure helpers for the web composer: reply context for Quanty draft assist,
 * combobox option ids and recipient validity. No DOM access, so vitest (node) covers them.
 */
import { isValidEmail } from './api-compose';

/** Reply context sent to /v1/ai/draft-assist. The backend accepts 20000 and clips to 12000; we send far less. */
export const REPLY_CONTEXT_MAX_CHARS = 6000;

export interface ReplyContextSource {
  messageId: string;
  from?: { name?: string; address: string };
  date?: string;
  subject?: string;
  body?: string;
  htmlBody?: string;
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

/** Converts HTML to plain text without touching the DOM. Output is data for the AI prompt, never rendered. */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);
}

export function findReplyTarget<T extends { messageId: string }>(messages: readonly T[], inReplyTo: string | undefined): T | undefined {
  if (!inReplyTo) return undefined;
  return messages.find((message) => message.messageId === inReplyTo);
}

/**
 * Plain-text context of the message being answered. Quoted lines (">") are dropped,
 * length is bounded, and it never contains Bcc, the signature or the user's own draft.
 */
export function buildReplyContext(message: ReplyContextSource | undefined, max = REPLY_CONTEXT_MAX_CHARS): string | undefined {
  if (!message) return undefined;
  const raw = (message.body ?? '').trim() || htmlToPlainText(message.htmlBody ?? '');
  const text = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return undefined;
  const sender = message.from ? (message.from.name?.trim() ? `${message.from.name.trim()} <${message.from.address}>` : message.from.address) : '';
  const head = [sender && `From: ${sender}`, message.date && `Date: ${message.date}`, message.subject && `Subject: ${message.subject}`]
    .filter(Boolean)
    .join('\n');
  const full = head ? `${head}\n\n${text}` : text;
  return full.length > max ? `${full.slice(0, Math.max(0, max - 1)).trimEnd()}…` : full;
}

/**
 * Body text read from editor HTML. Used while the composer is minimized: a `display: none` editor makes
 * `innerText` fall back to `textContent`, which drops line breaks, so the text is derived from the markup instead.
 */
export function minimizedBodyText(html: string): string {
  return htmlToPlainText(html).replace(/\u200b/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function optionId(fieldId: string, index: number): string {
  return `${fieldId}-opt-${index}`;
}

export function invalidRecipients(values: readonly string[]): string[] {
  return values.filter((value) => !isValidEmail(value));
}

/** Autosave runs only for unsaved edits with content, never while another save or a send is running, and never after close. */
export function shouldAutosave(state: {
  dirty: boolean;
  autosaving: boolean;
  sending: boolean;
  closed: boolean;
  hasContent: boolean;
}): boolean {
  return state.dirty && !state.autosaving && !state.sending && !state.closed && state.hasContent;
}
