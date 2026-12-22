/**
 * QuantMail web: compose-area API helpers (drafts, send with undo, contacts,
 * prefs, snippets) plus HTML content helpers. Owned by the W-compose agent.
 * Builds on the shared `request` helper; never edits lib/api.ts.
 */
import {
  ApiError,
  createDraft,
  deleteDraft,
  getOwnerId,
  listDrafts,
  request,
  updateDraft,
  type MailDraft,
  type SendPayload,
} from './api';

export { ApiError, deleteDraft };

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const EMAIL_RE = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]{2,}$/;

export function isValidEmail(value: string): boolean {
  return value.length <= 254 && EMAIL_RE.test(value.trim());
}

/** Max decoded attachment total accepted by the backend (20 MiB). */
export const MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;
/** The send endpoint accepts an undo-send hold of 1..60 seconds. */
export const UNDO_SEND_MAX_SECONDS = 60;

/** Turns an ApiError into a short user-facing message for compose flows. */
export function composeErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 0) return 'You appear to be offline. Check your connection and try again.';
    if (err.code === 'MESSAGE_TOO_LARGE') {
      return err.message || 'This message is too large for external recipients. Share large files from Files instead.';
    }
    if (err.status === 413 || err.code === 'ATTACHMENTS_TOO_LARGE' || err.code === 'PAYLOAD_TOO_LARGE') {
      return 'Attachments are too large. The total must stay under 20 MB.';
    }
    if (err.status === 403 && err.code === 'APPROVAL_REQUIRED') {
      return 'This send needs approval before it can go out.';
    }
    if (err.status === 409 && err.code === 'UNDO_WINDOW_CLOSED') {
      return 'Too late to undo. The message was already sent.';
    }
    if (err.status === 404) return `${fallback} The server does not support this yet.`;
    if (err.status === 401) return 'Your session expired. Sign in again.';
    return err.message || fallback;
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

export function isNotFound(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}

/** True when an undo request arrived after the hold expired (409 UNDO_WINDOW_CLOSED). */
export function isUndoWindowClosed(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'UNDO_WINDOW_CLOSED' || err.status === 409);
}

/* ------------------------------------------------------------------ */
/* Contacts                                                            */
/* ------------------------------------------------------------------ */

export interface ContactSuggestion {
  name: string;
  email: string;
}

export async function searchContacts(query: string, limit = 8): Promise<ContactSuggestion[]> {
  const q = query.trim().slice(0, 120);
  if (!q) return [];
  const params = new URLSearchParams({ q, limit: String(Math.min(Math.max(limit, 1), 25)) });
  const data = await request<{ contacts?: unknown; data?: unknown }>(`/v1/contacts?${params.toString()}`, {
    ownerOverride: getOwnerId(),
  });
  const raw = Array.isArray(data?.contacts) ? data.contacts : Array.isArray(data?.data) ? data.data : [];
  const out: ContactSuggestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const email = typeof rec.email === 'string' ? rec.email.trim() : '';
    if (!isValidEmail(email)) continue;
    const name =
      typeof rec.name === 'string' ? rec.name.trim() : typeof rec.displayName === 'string' ? rec.displayName.trim() : '';
    out.push({ name: name.slice(0, 120), email });
    if (out.length >= limit) break;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Prefs                                                               */
/* ------------------------------------------------------------------ */

export interface ComposePrefs {
  undoSendSeconds: number;
  /** Signature text; only meaningful when `signatureEnabled` is true. */
  signature?: string;
  signatureEnabled?: boolean;
}

export async function getComposePrefs(): Promise<ComposePrefs> {
  const data = await request<{ prefs?: Record<string, unknown> } & Record<string, unknown>>('/v1/prefs', {
    ownerOverride: getOwnerId(),
  });
  const prefs = (data?.prefs ?? data ?? {}) as Record<string, unknown>;
  const raw = Number(prefs.undoSendSeconds);
  const undoSendSeconds = Number.isFinite(raw) ? Math.min(Math.max(Math.round(raw), 0), UNDO_SEND_MAX_SECONDS) : 0;
  const signature = typeof prefs.signature === 'string' ? prefs.signature : undefined;
  const signatureEnabled = prefs.signatureEnabled === true;
  return { undoSendSeconds, signature, signatureEnabled };
}

/* ------------------------------------------------------------------ */
/* Availability ("Insert available times")                             */
/* ------------------------------------------------------------------ */

export interface AvailabilitySlot {
  start: string;
  end: string;
}

/**
 * Free slots from the calendar. Resolves to `null` when the calendar service is
 * not available (404/501), so the caller can say so instead of showing an error.
 */
export async function getFreeSlots(
  start: Date,
  end: Date,
  durationMinutes = 30,
): Promise<AvailabilitySlot[] | null> {
  const params = new URLSearchParams({
    start: start.toISOString(),
    end: end.toISOString(),
    durationMinutes: String(durationMinutes),
  });
  try {
    const data = await request<{ free?: unknown }>(`/v1/calendar/availability?${params.toString()}`, {
      ownerOverride: getOwnerId(),
    });
    const raw = Array.isArray(data?.free) ? data.free : [];
    const out: AvailabilitySlot[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.start !== 'string' || typeof rec.end !== 'string') continue;
      if (Number.isNaN(new Date(rec.start).getTime()) || Number.isNaN(new Date(rec.end).getTime())) continue;
      out.push({ start: rec.start, end: rec.end });
    }
    return out;
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 501)) return null;
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Drafts                                                              */
/* ------------------------------------------------------------------ */

export async function getDraft(draftId: string): Promise<MailDraft | null> {
  try {
    const data = await request<{ draft: MailDraft }>(`/v1/mail/drafts/${encodeURIComponent(draftId)}`, {
      ownerOverride: getOwnerId(),
    });
    return data?.draft ?? null;
  } catch (err) {
    if (!isNotFound(err)) throw err;
    const drafts = await listDrafts();
    return drafts.find((d) => d.draftId === draftId) ?? null;
  }
}

function validateAttachments(payload: SendPayload): void {
  const files = payload.attachments ?? [];
  if (files.some((file) => file.sizeBytes > 0 && !file.contentBase64?.trim())) {
    throw new ApiError('File content is missing. Attach the file again.', 400, 'CONTENT_UNAVAILABLE');
  }
  if (files.reduce((n, file) => n + file.sizeBytes, 0) > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new ApiError('Attachments are too large.', 413, 'ATTACHMENTS_TOO_LARGE');
  }
}

/** Creates the draft when `draftId` is undefined, otherwise updates it. */
export async function saveDraft(
  draftId: string | undefined,
  payload: SendPayload,
  options?: { signal?: AbortSignal; onCreated?: (id: string) => void },
): Promise<MailDraft> {
  options?.signal?.throwIfAborted();
  validateAttachments(payload);
  let saved = draftId ? await updateDraft(draftId, payload) : await createDraft(payload);
  options?.signal?.throwIfAborted();
  if (!saved?.draftId?.trim() || (draftId && saved.draftId !== draftId)) {
    throw new ApiError('Could not confirm the saved draft.', 502, 'BAD_RESPONSE');
  }
  const id = saved.draftId;
  const files = payload.attachments ?? [];
  const verifyHeaders = (draft: MailDraft) => {
    if (draft?.draftId !== id || (payload.threadId && draft.threadId !== payload.threadId) ||
        (payload.inReplyTo && draft.inReplyTo !== payload.inReplyTo) ||
        payload.references?.some((ref, i) => draft.references?.[i] !== ref)) {
      throw new ApiError('Could not verify the reply. Check Drafts before sending.', 502, 'INCOMPLETE_DRAFT');
    }
  };
  verifyHeaders(saved);
  if (!draftId) options?.onCreated?.(id);
  // Older draft POST handlers omit attachments. PATCH that exact draft, never create a second one.
  if (!draftId && files.length && !saved.attachments?.length) {
    saved = await updateDraft(id, payload);
    options?.signal?.throwIfAborted();
    verifyHeaders(saved);
  }
  if ((payload.attachments && (saved.attachments?.length ?? 0) !== files.length) ||
      files.some((file, i) => saved.attachments?.[i]?.filename !== file.filename.trim() ||
        (saved.attachments?.[i]?.contentBase64 ?? '') !== file.contentBase64)) {
    throw new ApiError('Could not verify the reply or attachments. Check Drafts before sending.', 502, 'INCOMPLETE_DRAFT');
  }
  return saved;
}

/* ------------------------------------------------------------------ */
/* Send with undo                                                      */
/* ------------------------------------------------------------------ */

export type ComposeImportance = 'low' | 'normal' | 'high';

export interface ComposeSendPayload extends SendPayload {
  undoSendSeconds?: number;
  threadId?: string;
  /** Omitted for normal importance. */
  importance?: ComposeImportance;
}

export type ComposeSendOutcome =
  | { kind: 'pending'; jobId: string; sendAt: number }
  | { kind: 'scheduled'; jobId?: string; scheduledAt?: string }
  | { kind: 'sent'; messageId?: string; threadId?: string };

export async function sendComposedMail(payload: ComposeSendPayload): Promise<ComposeSendOutcome> {
  if (!payload.to.length && !(payload.cc?.length) && !(payload.bcc?.length)) {
    throw new ApiError('Add at least one recipient.', 400, 'VALIDATION');
  }
  const all = [...payload.to, ...(payload.cc ?? []), ...(payload.bcc ?? [])];
  const bad = all.find((a) => !isValidEmail(a));
  if (bad) throw new ApiError(`"${bad}" is not a valid email address.`, 400, 'VALIDATION');
  validateAttachments(payload);
  const { attachments, ...rest } = payload;
  const body: Omit<ComposeSendPayload, 'attachments'> & {
    ownerId: string;
    html?: string;
    attachments: Array<{ filename: string; contentType: string; contentBase64: string }>;
  } = {
    ownerId: getOwnerId(),
    ...rest,
    // The spec names the field `html`; the current server reads `htmlBody`. Send both.
    html: rest.htmlBody,
    attachments: (attachments ?? []).map(({ filename, contentType, contentBase64 }) => ({
      filename,
      contentType,
      contentBase64,
    })),
  };
  if (!body.html) delete body.html;
  if (body.undoSendSeconds !== undefined) {
    body.undoSendSeconds = Math.min(Math.max(Math.round(body.undoSendSeconds), 0), UNDO_SEND_MAX_SECONDS);
    if (body.undoSendSeconds === 0 || body.scheduledAt) delete body.undoSendSeconds;
  }
  const res = await request<Record<string, unknown>>('/v1/mail/send', { method: 'POST', body });
  const status = String(res?.status ?? '').toLowerCase();
  const jobId = typeof res?.jobId === 'string' ? res.jobId : undefined;
  // Undo-send replies 202 { jobId } (status may be omitted); treat any held job as pending.
  if (jobId && (status === 'pending' || (!status && body.undoSendSeconds !== undefined))) {
    const parsed = typeof res.sendAt === 'string' || typeof res.sendAt === 'number' ? new Date(res.sendAt).getTime() : NaN;
    const sendAt = Number.isFinite(parsed) ? parsed : Date.now() + (body.undoSendSeconds ?? 0) * 1000;
    return { kind: 'pending', jobId, sendAt };
  }
  if (status === 'scheduled') {
    // A scheduled send replies 202 { status: 'SCHEDULED', job: { jobId, scheduledAt } } with no top-level jobId.
    const job = res.job && typeof res.job === 'object' ? (res.job as Record<string, unknown>) : undefined;
    const nestedId = typeof job?.jobId === 'string' && job.jobId ? job.jobId : undefined;
    const nestedAt = typeof job?.scheduledAt === 'string' ? job.scheduledAt : undefined;
    return {
      kind: 'scheduled',
      jobId: jobId ?? nestedId ?? (typeof res.messageId === 'string' ? res.messageId : undefined),
      scheduledAt: typeof res.scheduledAt === 'string' ? res.scheduledAt : nestedAt ?? payload.scheduledAt,
    };
  }
  if (status === 'failed') {
    throw new ApiError('The message could not be sent.', 502, 'SEND_FAILED');
  }
  return {
    kind: 'sent',
    messageId: typeof res?.messageId === 'string' ? res.messageId : undefined,
    threadId: typeof res?.threadId === 'string' ? res.threadId : undefined,
  };
}

/**
 * Cancels a message held by undo-send before the server dispatches it.
 * Throws ApiError 409 UNDO_WINDOW_CLOSED when the message already left;
 * use `isUndoWindowClosed` to detect that case.
 */
export async function undoPendingSend(jobId: string): Promise<void> {
  await request(`/v1/mail/send/${encodeURIComponent(jobId)}/undo`, {
    method: 'POST',
    body: { ownerId: getOwnerId() },
  });
}

export async function cancelScheduledSend(jobId: string): Promise<void> {
  await request(`/v1/mail/scheduled/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    ownerOverride: getOwnerId(),
  });
}

export type SendJobStatus = 'SCHEDULED' | 'SENT' | 'CANCELLED' | 'FAILED';

export interface SendJobState {
  status: SendJobStatus;
  error?: string;
}

/** GET /v1/mail/scheduled/:jobId. Resolves to null when the job is unknown (404). */
export async function getSendJobState(jobId: string): Promise<SendJobState | null> {
  try {
    const data = await request<{ job?: { status?: unknown; error?: unknown } }>(
      `/v1/mail/scheduled/${encodeURIComponent(jobId)}`,
      { ownerOverride: getOwnerId() },
    );
    const status = String(data?.job?.status ?? '').toUpperCase();
    if (status !== 'SCHEDULED' && status !== 'SENT' && status !== 'CANCELLED' && status !== 'FAILED') return null;
    const error = typeof data?.job?.error === 'string' && data.job.error ? data.job.error : undefined;
    return { status, error };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/**
 * Waits for a held (undo-send) job to leave SCHEDULED. Polls from `sendAt` + 1.5 s,
 * every 2 s, for at most ~30 s. Resolves to null when the state stays unknown.
 */
export async function waitForSendJob(jobId: string, sendAt: number): Promise<SendJobState | null> {
  const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, Math.max(0, ms)));
  await sleep(sendAt - Date.now() + 1500);
  for (let attempt = 0; attempt < 15; attempt += 1) {
    let state: SendJobState | null = null;
    try {
      state = await getSendJobState(jobId);
    } catch {
      state = null; // transient (offline, 5xx): try again
    }
    if (state && state.status !== 'SCHEDULED') return state;
    await sleep(2000);
  }
  return null;
}

/** User-facing text for a background send that failed after the undo window. */
export function sendJobFailureMessage(error: string | undefined): string {
  if (error && /too large/i.test(error)) return error;
  return 'Your message could not be sent. Open it to try again.';
}

/* ------------------------------------------------------------------ */
/* Snippets (backed by /v1/templates)                                  */
/* ------------------------------------------------------------------ */

export interface Snippet {
  id: string;
  name: string;
  subject: string;
  html: string;
  text: string;
  icon?: string;
  updatedAt: string;
}

export interface SnippetInput {
  id?: string;
  name: string;
  subject: string;
  html: string;
  icon?: string;
}

const SNIPPET_NAME_MAX = 120;
const SNIPPET_SUBJECT_MAX = 300;
const SNIPPET_ICON_MAX = 16;
const SNIPPET_HTML_MAX = 200 * 1024;

function toSnippet(raw: unknown): Snippet | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  const html = typeof r.html === 'string' ? extractBody(r.html) : '';
  return {
    id: r.id,
    name: typeof r.name === 'string' && r.name.trim() ? r.name : 'Untitled',
    subject: typeof r.subject === 'string' ? r.subject : '',
    html,
    text: typeof r.text === 'string' && r.text ? r.text : htmlToText(html),
    icon: typeof r.icon === 'string' && r.icon ? r.icon.slice(0, SNIPPET_ICON_MAX) : undefined,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
  };
}

export async function listSnippets(): Promise<Snippet[]> {
  const data = await request<{ data?: unknown[] }>('/v1/templates');
  const list = Array.isArray(data?.data) ? data.data : [];
  // System templates (welcome, OTP, ...) are server mail, not the user's snippets.
  const own = list.filter((t) => !(t && typeof t === 'object' && (t as Record<string, unknown>).system === true));
  return own.map(toSnippet).filter((s): s is Snippet => s !== null);
}

/**
 * Creates via POST /v1/templates; updates via PATCH /v1/templates/:id.
 * A 404 on update (snippet deleted elsewhere) falls back to the POST upsert,
 * which accepts `id`, so the edit still persists.
 */
export async function saveSnippet(input: SnippetInput): Promise<Snippet> {
  const name = input.name.trim().slice(0, SNIPPET_NAME_MAX);
  if (!name) throw new ApiError('Give the snippet a name.', 400, 'VALIDATION');
  const html = sanitizeHtml(input.html).trim() || '<p></p>';
  if (html.length > SNIPPET_HTML_MAX) throw new ApiError('Snippet body is too long.', 413, 'PAYLOAD_TOO_LARGE');
  const body: Record<string, unknown> = {
    name,
    subject: input.subject.trim().slice(0, SNIPPET_SUBJECT_MAX),
    html,
    text: htmlToText(html),
  };
  if (input.icon) body.icon = input.icon.slice(0, SNIPPET_ICON_MAX);
  let res: Record<string, unknown>;
  if (input.id) {
    try {
      res = await request<Record<string, unknown>>(`/v1/templates/${encodeURIComponent(input.id)}`, {
        method: 'PATCH',
        body,
      });
    } catch (err) {
      if (!isNotFound(err)) throw err;
      res = await request<Record<string, unknown>>('/v1/templates', { method: 'POST', body: { ...body, id: input.id } });
    }
  } else {
    res = await request<Record<string, unknown>>('/v1/templates', { method: 'POST', body });
  }
  const record = toSnippet(res?.template ?? res?.data ?? res);
  if (!record) throw new ApiError('The server returned an invalid snippet.', 502, 'BAD_RESPONSE');
  return record;
}

/** PATCH /v1/templates/:id with only the icon. */
export async function updateSnippetIcon(id: string, icon: string | null): Promise<Snippet> {
  const res = await request<Record<string, unknown>>(`/v1/templates/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { icon: icon ? icon.slice(0, SNIPPET_ICON_MAX) : null },
  });
  const record = toSnippet(res?.template ?? res?.data ?? res);
  if (!record) throw new ApiError('The server returned an invalid snippet.', 502, 'BAD_RESPONSE');
  return record;
}

export async function deleteSnippet(id: string): Promise<void> {
  await request(`/v1/templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------------ */
/* HTML helpers                                                        */
/* ------------------------------------------------------------------ */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function textToHtml(text: string): string {
  if (!text) return '';
  return text
    .split(/\r?\n/)
    .map((line) => (line ? `<div>${escapeHtml(line)}</div>` : '<div><br></div>'))
    .join('');
}

const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'BLOCKQUOTE', 'PRE', 'UL', 'OL', 'TABLE']);

/** DOM walk instead of innerText so it works on hidden/detached nodes. */
export function htmlToText(html: string): string {
  if (!html) return '';
  if (typeof DOMParser === 'undefined') return html.replace(/<[^>]+>/g, '');
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? '';
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (el.tagName === 'BR') {
      out += '\n';
      return;
    }
    const block = BLOCK_TAGS.has(el.tagName);
    if (block && out && !out.endsWith('\n')) out += '\n';
    if (el.tagName === 'LI') out += '• ';
    el.childNodes.forEach(walk);
    if (block && !out.endsWith('\n')) out += '\n';
  };
  doc.body.childNodes.forEach(walk);
  return out.replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
}

/** Prebuilt templates are full documents; keep only the body content. */
export function extractBody(html: string): string {
  const m = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  return m ? m[1].trim() : html;
}

const ALLOWED_TAGS = new Set([
  'A', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'BR', 'P', 'DIV', 'SPAN', 'UL', 'OL', 'LI',
  'BLOCKQUOTE', 'PRE', 'CODE', 'H1', 'H2', 'H3', 'H4', 'HR', 'IMG', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'FONT',
]);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'SVG', 'MATH', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE']);
const SAFE_URL = /^(https?:|mailto:)/i;
const SAFE_COLOR = /^[#a-z0-9(),.%\s]+$/i;

function cleanStyle(style: string): string {
  const kept: string[] = [];
  for (const part of style.split(';')) {
    const idx = part.indexOf(':');
    if (idx < 0) continue;
    const prop = part.slice(0, idx).trim().toLowerCase();
    const value = part.slice(idx + 1).trim();
    if ((prop === 'color' || prop === 'background-color') && SAFE_COLOR.test(value) && value.length < 40) {
      kept.push(`${prop}: ${value}`);
    }
  }
  return kept.join('; ');
}

export function sanitizeHtml(html: string): string {
  if (!html) return '';
  if (typeof DOMParser === 'undefined') return escapeHtml(html);
  const doc = new DOMParser().parseFromString(`<body>${extractBody(html)}</body>`, 'text/html');
  const clean = (parent: Element) => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.remove();
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      const tag = el.tagName.toUpperCase();
      if (DROP_TAGS.has(tag)) {
        el.remove();
        continue;
      }
      clean(el);
      if (!ALLOWED_TAGS.has(tag)) {
        el.replaceWith(...Array.from(el.childNodes));
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim();
        if (name === 'href' && tag === 'A' && SAFE_URL.test(value)) continue;
        if (name === 'src' && tag === 'IMG' && /^https?:/i.test(value)) continue;
        if ((name === 'alt' || name === 'title') && value.length < 300) continue;
        if (name === 'color' && tag === 'FONT' && SAFE_COLOR.test(value)) continue;
        if (name === 'style') {
          const s = cleanStyle(value);
          if (s) {
            el.setAttribute('style', s);
            continue;
          }
        }
        el.removeAttribute(attr.name);
      }
      if (tag === 'A' && el.hasAttribute('href')) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }
  };
  clean(doc.body);
  return doc.body.innerHTML;
}

/** Normalises a user-entered link; returns null when unsafe. */
export function normalizeLink(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.length > 2048) return null;
  if (isValidEmail(value)) return `mailto:${value}`;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  if (!SAFE_URL.test(withScheme)) return null;
  try {
    const url = new URL(withScheme);
    return url.href;
  } catch {
    return null;
  }
}
