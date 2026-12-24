/**
 * Compose-specific API wrappers for the mobile app.
 *
 * Contract (brief): POST /v1/mail/send, /v1/mail/drafts[/:id], DELETE /v1/mail/scheduled/:jobId,
 * GET /v1/accounts, GET /v1/contacts?q=, GET /v1/templates. Parsers are tolerant of wrapped
 * (`{draft}`, `{contacts}`) and bare responses so the screen keeps working while routes land.
 */
import * as Crypto from 'expo-crypto';
import { apiClient, isApiError } from './api-client';
import { readCachedPrefs } from './api-settings';
import { UNDO_SEND_DEFAULT_SECONDS, UNDO_SEND_MAX_SECONDS } from './undo-send-options';
import type { Account, EmailTemplateSnippet, TemplateCategory } from '../types';
import { normalizeDraft, type ComposeAttachmentInput, type ComposeDraft, type DraftInput } from './compose-drafts';

export { normalizeDraft, MAX_ATTACHMENT_BYTES as MAX_ATTACHMENT_TOTAL_BYTES } from './compose-drafts';
export type { ComposeAttachmentInput, ComposeDraft, DraftInput } from './compose-drafts';
// A stored preference of 0 means Off; the send API accepts only positive delays.
export const UNDO_SEND_MIN_SECONDS = 1;
export { UNDO_SEND_MAX_SECONDS, UNDO_SEND_DEFAULT_SECONDS };

export type MailImportance = 'low' | 'normal' | 'high';

export interface SendMailRequest {
  accountId?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  attachments?: ComposeAttachmentInput[];
  scheduledAt?: string;
  /** Integer 1..60. Omit (never send 0) for an immediate send, and never combine with `scheduledAt`. */
  undoSendSeconds?: number;
  importance?: MailImportance;
  /** Stable per-send request identity, reused when a queued send is retried. */
  idempotencyKey?: string;
}

/** Normalized send result. `jobId` is set when the send can still be cancelled. */
export interface SendMailResult {
  status: 'pending' | 'scheduled' | 'sent';
  jobId?: string;
  sendAt?: string;
}

export interface ContactSuggestion {
  email: string;
  name?: string;
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return value && typeof value === 'object' ? (value as Json) : {};
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function listFrom(res: unknown, key: string): unknown[] {
  if (Array.isArray(res)) return res;
  const wrapped = asObject(res)[key];
  return Array.isArray(wrapped) ? wrapped : [];
}

// ---------------------------------------------------------------- errors

export function isNotFoundError(err: unknown): boolean {
  return isApiError(err) && err.status === 404;
}

/** User-facing message, mirroring apps/web/src/lib/api-compose.ts `composeErrorMessage`. */
export function describeComposeError(err: unknown, fallback: string): string {
  if (isApiError(err)) {
    if (err.status === 0) return 'You appear to be offline. Check your connection and try again.';
    if (err.code === 'MESSAGE_TOO_LARGE') {
      return err.message || 'This message is too large for external recipients. Share large files from Files instead.';
    }
    if (err.status === 413 || err.code === 'ATTACHMENTS_TOO_LARGE' || err.code === 'PAYLOAD_TOO_LARGE') {
      return 'Attachments are too large. Keep the total under 20 MiB.';
    }
    if (err.status === 403 && err.code === 'APPROVAL_REQUIRED') {
      return 'This send needs approval before it can go out.';
    }
    if (err.status === 404) return `${fallback} The server does not support this yet.`;
    if (err.message && err.message !== '[object Object]') return err.message;
    return fallback;
  }
  if (err instanceof Error && err.message && err.message !== '[object Object]') {
    if (/network request failed/i.test(err.message)) {
      return 'You appear to be offline. Check your connection and try again.';
    }
    return err.message;
  }
  return fallback;
}

// ---------------------------------------------------------------- send

export function normalizeSendResult(res: unknown): SendMailResult {
  const obj = asObject(res);
  const job = asObject(obj.job);
  const jobId = str(obj.jobId) ?? str(job.jobId) ?? str(job.id);
  const sendAt = str(obj.sendAt) ?? str(obj.scheduledAt) ?? str(job.sendAt) ?? str(job.scheduledAt);
  const raw = (str(obj.status) ?? '').toLowerCase();
  let status: SendMailResult['status'];
  if (raw === 'pending') status = 'pending';
  else if (raw === 'scheduled') status = 'scheduled';
  else if (raw === 'sent') status = 'sent';
  else status = jobId ? 'pending' : 'sent';
  return { status, jobId, sendAt };
}

/** 128-bit RFC 4122 UUID via the existing expo-crypto dependency (36 printable ASCII chars). */
export function createSendIdempotencyKey(): string {
  return Crypto.randomUUID();
}

/**
 * Builds the payload for a new logical send with a fresh request identity. Call once at first
 * submit and keep the returned payload (including in the outbox) for every retry; do not call
 * this again for a queued retry or reuse a key from a draft. The server retains keys for 24h,
 * so this reduces duplicate sends within that window, not an exactly-once guarantee.
 */
export function withNewSendIdempotencyKey(
  input: SendMailRequest,
): SendMailRequest & { idempotencyKey: string } {
  return { ...input, idempotencyKey: createSendIdempotencyKey() };
}

/**
 * POST /v1/mail/send. The optional `idempotencyKey` is sent as part of the body when present;
 * legacy callers without one keep the original request shape.
 */
export async function sendMail(input: SendMailRequest): Promise<SendMailResult> {
  const res = await apiClient.call<unknown>('/v1/mail/send', { method: 'POST', body: input });
  return normalizeSendResult(res);
}

/** Cancels a scheduled (send later) message. */
export async function cancelScheduledSend(jobId: string): Promise<void> {
  await apiClient.call<unknown>(`/v1/mail/scheduled/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
}

/** Cancels a send still inside its undo window. The server answers 409 UNDO_WINDOW_CLOSED once it has gone out. */
export async function undoPendingSend(jobId: string): Promise<void> {
  await apiClient.call<unknown>(`/v1/mail/send/${encodeURIComponent(jobId)}/undo`, { method: 'POST', body: {} });
}

/** True when an undo or cancel failed because the message already went out or no longer exists. */
export function isUndoTooLateError(err: unknown): boolean {
  return isApiError(err) && (err.status === 404 || err.status === 409 || err.code === 'UNDO_WINDOW_CLOSED');
}

export interface SendJobState {
  status: 'SCHEDULED' | 'SENT' | 'CANCELLED' | 'FAILED';
  error?: string;
}

/** GET /v1/mail/scheduled/:jobId. Null when the job is unknown or the server lacks the route. */
export async function getSendJobState(jobId: string): Promise<SendJobState | null> {
  try {
    const res = asObject(await apiClient.call<unknown>(`/v1/mail/scheduled/${encodeURIComponent(jobId)}`, { method: 'GET' }));
    const job = asObject(res.job);
    const status = (str(job.status) ?? '').toUpperCase();
    if (status !== 'SCHEDULED' && status !== 'SENT' && status !== 'CANCELLED' && status !== 'FAILED') return null;
    return { status, error: str(job.error) };
  } catch (err) {
    if (isNotFoundError(err)) return null;
    throw err;
  }
}

/**
 * Polls a held (undo-send) job until it leaves SCHEDULED, at most `attempts` times
 * 1.5 s apart. Null when the state stays unknown.
 */
export async function waitForSendJob(jobId: string, attempts = 6): Promise<SendJobState | null> {
  for (let i = 0; i < attempts; i += 1) {
    let state: SendJobState | null = null;
    try {
      state = await getSendJobState(jobId);
    } catch {
      state = null;
    }
    if (state && state.status !== 'SCHEDULED') return state;
    if (state === null && i > 0) return null;
    await new Promise<void>((resolve) => setTimeout(resolve, 1500));
  }
  return null;
}

/** User-facing text for a held send that failed after the undo window. */
export function sendJobFailureMessage(error: string | undefined): string {
  if (error && /too large/i.test(error)) return error;
  return 'This email could not be sent. Check it and try again.';
}

/**
 * Undo-send window in seconds from cached prefs, clamped to 0..60. 0 means "off" locally;
 * use `undoSendParam` to turn it into a value that is safe to put on the wire.
 */
export async function readUndoSendSeconds(): Promise<number> {
  try {
    const prefs = (await readCachedPrefs()) as { undoSendSeconds?: unknown };
    const value = prefs?.undoSendSeconds;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.max(0, Math.min(UNDO_SEND_MAX_SECONDS, Math.round(value)));
    }
  } catch {
    // fall through to default
  }
  return UNDO_SEND_DEFAULT_SECONDS;
}

/**
 * Wire value for `undoSendSeconds`: an integer in 1..60, or `undefined` when the field must be
 * omitted (undo is off, the value is not a finite number, or the message is scheduled).
 */
export function undoSendParam(seconds: number, scheduledAt?: string | null): number | undefined {
  if (scheduledAt) return undefined;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return undefined;
  const whole = Math.round(seconds);
  if (whole < UNDO_SEND_MIN_SECONDS) return undefined;
  return Math.min(UNDO_SEND_MAX_SECONDS, whole);
}

// ---------------------------------------------------------------- availability

export interface AvailabilitySlot {
  start: string;
  end: string;
}

/** GET /v1/calendar/availability -> `{ busy, free }`; only the free slots are returned. */
export async function fetchFreeSlots(
  start: Date,
  end: Date,
  durationMinutes = 30,
): Promise<AvailabilitySlot[]> {
  const res = await apiClient.call<unknown>('/v1/calendar/availability', {
    method: 'GET',
    params: { start: start.toISOString(), end: end.toISOString(), durationMinutes: String(durationMinutes) },
  });
  const out: AvailabilitySlot[] = [];
  for (const item of listFrom(res, 'free')) {
    const obj = asObject(item);
    const s = str(obj.start);
    const e = str(obj.end);
    if (s && e && Number.isFinite(Date.parse(s)) && Number.isFinite(Date.parse(e))) out.push({ start: s, end: e });
  }
  return out;
}

// ---------------------------------------------------------------- drafts

function requireDraft(res: unknown, expectedId?: string): ComposeDraft {
  const draft = normalizeDraft(res);
  if (!draft || (expectedId && draft.draftId !== expectedId)) throw new Error('The server returned an invalid draft.');
  return draft;
}

export async function createDraft(input: DraftInput): Promise<ComposeDraft> {
  return requireDraft(await apiClient.call<unknown>('/v1/mail/drafts', { method: 'POST', body: input }));
}

export async function updateDraft(draftId: string, input: DraftInput): Promise<ComposeDraft> {
  const res = await apiClient.call<unknown>(`/v1/mail/drafts/${encodeURIComponent(draftId)}`, {
    method: 'PATCH',
    body: input,
  });
  return requireDraft(res, draftId);
}

export async function getDraft(draftId: string): Promise<ComposeDraft> {
  return requireDraft(
    await apiClient.call<unknown>(`/v1/mail/drafts/${encodeURIComponent(draftId)}`, { method: 'GET' }),
    draftId,
  );
}

export async function deleteDraft(draftId: string): Promise<void> {
  await apiClient.call<unknown>(`/v1/mail/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------- accounts, contacts, templates

export async function listAccounts(): Promise<Account[]> {
  const res = await apiClient.call<unknown>('/v1/accounts', { method: 'GET' });
  return listFrom(res, 'accounts')
    .map(asObject)
    .filter((a) => str(a.accountId) && str(a.email)) as unknown as Account[];
}

export async function searchContacts(q: string, limit = 8): Promise<ContactSuggestion[]> {
  const query = q.trim();
  if (query.length === 0) return [];
  const res = await apiClient.call<unknown>('/v1/contacts', {
    method: 'GET',
    params: { q: query, limit: String(limit) },
  });
  const seen = new Set<string>();
  const out: ContactSuggestion[] = [];
  for (const item of listFrom(res, 'contacts')) {
    const obj = asObject(item);
    const email = str(obj.email) ?? str(obj.address);
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ email, name: str(obj.name) ?? str(obj.displayName) });
    if (out.length >= limit) break;
  }
  return out;
}

const TEMPLATE_CATEGORIES: TemplateCategory[] = ['QUICK_REPLY', 'SNIPPET', 'OUTREACH'];

export async function listTemplates(): Promise<EmailTemplateSnippet[]> {
  const res = await apiClient.call<unknown>('/v1/templates', { method: 'GET' });
  const out: EmailTemplateSnippet[] = [];
  // Server shape: { data: EmailTemplate[] } with html/text; older shapes used { templates } + body.
  const items = listFrom(res, 'data');
  for (const item of items.length > 0 ? items : listFrom(res, 'templates')) {
    const obj = asObject(item);
    // System templates (welcome, OTP, ...) are server mail, not the user's snippets.
    if (obj.system === true) continue;
    const templateId = str(obj.templateId) ?? str(obj.id);
    const body =
      typeof obj.body === 'string'
        ? obj.body
        : typeof obj.text === 'string'
          ? obj.text
          : typeof obj.html === 'string'
            ? obj.html.replace(/<[^>]+>/g, '').trim()
            : undefined;
    if (!templateId || body === undefined) continue;
    const category = TEMPLATE_CATEGORIES.includes(obj.category as TemplateCategory)
      ? (obj.category as TemplateCategory)
      : 'SNIPPET';
    out.push({
      templateId,
      title: str(obj.title) ?? str(obj.name) ?? 'Untitled template',
      category,
      subject: str(obj.subject),
      body,
      shortcut: str(obj.shortcut),
    });
  }
  return out;
}
