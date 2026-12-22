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

export type RecipientFieldName = 'to' | 'cc' | 'bcc';

export type QuickSchedule = 'plus1h' | 'tomorrow';

/** The send time a quick schedule option resolves to: one hour from now, or tomorrow at 9:00 local time. */
export function quickScheduleTime(mode: QuickSchedule, now: Date): Date {
  if (mode === 'plus1h') return new Date(now.getTime() + 3_600_000);
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date;
}

/** "Today, 3:45 PM", "Tomorrow, Thu 9:00 AM" or "Fri, Jan 3, 9:00 AM": the day word plus a clock time. */
export function resolvedTimeLabel(when: Date, now: Date, locale?: string): string {
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(when);
  const dayStart = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((dayStart(when) - dayStart(now)) / 86_400_000);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Tomorrow, ${new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(when)} ${time}`;
  return `${new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric' }).format(when)}, ${time}`;
}

/** Index to focus after Tab or Shift+Tab inside a trapped panel, wrapping at both ends. -1 means nothing focusable. */
export function trapFocusIndex(count: number, current: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (current < 0) return backwards ? count - 1 : 0;
  if (backwards) return current === 0 ? count - 1 : current - 1;
  return current === count - 1 ? 0 : current + 1;
}

/** First invalid address in To, then Cc, then Bcc, so Send can focus the field that holds it. */
export function firstInvalidField(
  fields: Readonly<Record<RecipientFieldName, readonly string[]>>,
): { field: RecipientFieldName; address: string } | null {
  for (const field of ['to', 'cc', 'bcc'] as const) {
    const address = invalidRecipients(fields[field])[0];
    if (address !== undefined) return { field, address };
  }
  return null;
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
