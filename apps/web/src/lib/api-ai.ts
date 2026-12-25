/**
 * Quanty AI mail assistant client (web).
 *
 * Talks to the `/v1/ai/*` routes mounted by the QuantMail backend. Auth and base URL follow
 * the same conventions as `lib/api.ts` (bearer session token + `apiBase()`).
 * Failures are returned as structured values so callers keep the `code` and `retryAfter`.
 */
import { ApiError, apiBase, clearSession, getSessionToken, request, UNAUTHORIZED_EVENT } from '@/lib/api';
import { isValidEmail } from '@/lib/api-compose';

export type AiFailureCode =
  | 'AI_UNAVAILABLE'
  | 'AI_QUOTA_EXCEEDED'
  | 'UNAUTHORIZED'
  | (string & {});

export interface QuantyAiFailure {
  ok: false;
  code: AiFailureCode;
  message: string;
  retryAfter: number | null;
}

export interface QuantyDetectedEvent {
  title: string;
  dateHint: string;
  startDate?: string;
}

export type QuantyThreadSummarySuccess = {
  ok: true;
  summaryBullets: string[];
  actionItems: string[];
  detectedOtp: string | null;
  detectedEvents: QuantyDetectedEvent[];
};

export type QuantyThreadSummaryResult =
  | QuantyThreadSummarySuccess
  | (QuantyAiFailure & { detectedOtp: string | null });

export const DRAFT_ASSIST_MODES = ['formal', 'concise', 'friendly', 'hinglish', 'reply'] as const;
export type DraftAssistMode = (typeof DRAFT_ASSIST_MODES)[number];

export interface DraftAssistInput {
  mode: DraftAssistMode;
  subject: string;
  currentBody: string;
  replyContext?: string;
  customPrompt?: string;
}

export type QuantyDraftAssistResult =
  | { ok: true; subject: string; body: string }
  | QuantyAiFailure;

export interface QuantySmartSearchSuccess {
  ok: true;
  query: string;
  hasFiles?: boolean;
  from?: string;
  afterDate?: string;
  beforeDate?: string;
}

export type QuantySmartSearchResult = QuantySmartSearchSuccess | QuantyAiFailure;

const UNAVAILABLE_MESSAGE = 'Quanty AI is temporarily unavailable.';
const QUOTA_MESSAGE = 'Quanty AI daily limit reached. Try again after the quota resets.';

type InternalFailure = QuantyAiFailure & { detectedOtp?: string | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unavailableFailure(): InternalFailure {
  return { ok: false, code: 'AI_UNAVAILABLE', message: UNAVAILABLE_MESSAGE, retryAfter: null };
}

function retryAfterFromResponse(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null;
  }
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) {
    const diff = Math.ceil((at - Date.now()) / 1000);
    return diff > 0 ? diff : null;
  }
  return null;
}

function failureFrom(parsed: unknown, response: Response): InternalFailure {
  if (isRecord(parsed) && parsed['ok'] === false && typeof parsed['code'] === 'string') {
    const retryRaw = parsed['retryAfter'];
    const retryAfter =
      typeof retryRaw === 'number' && Number.isFinite(retryRaw) && retryRaw >= 0
        ? retryRaw
        : retryAfterFromResponse(response);
    const message =
      typeof parsed['message'] === 'string' && parsed['message'].trim()
        ? parsed['message']
        : UNAVAILABLE_MESSAGE;
    const failure: InternalFailure = { ok: false, code: parsed['code'], message, retryAfter };
    if ('detectedOtp' in parsed) {
      failure.detectedOtp = typeof parsed['detectedOtp'] === 'string' ? parsed['detectedOtp'] : null;
    }
    return failure;
  }
  const envelope = isRecord(parsed) && isRecord(parsed['error']) ? parsed['error'] : null;
  if (envelope && typeof envelope['code'] === 'string') {
    const retryRaw = envelope['retryAfterSeconds'];
    const retryAfter =
      typeof retryRaw === 'number' && Number.isFinite(retryRaw) && retryRaw >= 0
        ? retryRaw
        : retryAfterFromResponse(response);
    const message =
      typeof envelope['message'] === 'string' && envelope['message'].trim()
        ? envelope['message']
        : UNAVAILABLE_MESSAGE;
    return { ok: false, code: envelope['code'], message, retryAfter };
  }
  if (response.status === 429) {
    return {
      ok: false,
      code: 'AI_QUOTA_EXCEEDED',
      message: QUOTA_MESSAGE,
      retryAfter: retryAfterFromResponse(response),
    };
  }
  if (response.status === 401) {
    return { ok: false, code: 'UNAUTHORIZED', message: 'Sign in required', retryAfter: null };
  }
  return { ...unavailableFailure(), retryAfter: retryAfterFromResponse(response) };
}

async function aiPost(
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<{ ok: true; parsed: unknown } | { ok: false; failure: InternalFailure }> {
  const url = `${apiBase()}${path}`;
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  };
  const token = getSessionToken();
  if (token) headers['authorization'] = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      cache: 'no-store',
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    return { ok: false, failure: unavailableFailure() };
  }

  const text = await response.text().catch(() => '');
  let parsed: unknown;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = undefined;
    }
  }

  if (response.status === 401) {
    if (!signal?.aborted && token && token === getSessionToken() && typeof window !== 'undefined') {
      clearSession();
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
    if (isRecord(parsed)) return { ok: false, failure: failureFrom(parsed, response) };
    return { ok: false, failure: { ok: false, code: 'UNAUTHORIZED', message: 'Sign in required', retryAfter: null } };
  }

  if (!response.ok) {
    return { ok: false, failure: isRecord(parsed) ? failureFrom(parsed, response) : failureFrom(undefined, response) };
  }
  if (parsed === undefined) return { ok: false, failure: unavailableFailure() };
  if (isRecord(parsed) && parsed['ok'] === false) {
    return { ok: false, failure: failureFrom(parsed, response) };
  }
  return { ok: true, parsed };
}

function toPublicFailure(failure: InternalFailure): QuantyAiFailure {
  return { ok: false, code: failure.code, message: failure.message, retryAfter: failure.retryAfter };
}

function normalizeEvents(value: unknown): QuantyDetectedEvent[] {
  if (!Array.isArray(value)) return [];
  const events: QuantyDetectedEvent[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const title = item['title'];
    const dateHint = item['dateHint'];
    if (typeof title !== 'string' || !title.trim()) continue;
    const event: QuantyDetectedEvent = {
      title: title.trim(),
      dateHint: typeof dateHint === 'string' ? dateHint.trim() : '',
    };
    if (typeof item['startDate'] === 'string' && item['startDate'].trim()) {
      event.startDate = item['startDate'].trim();
    }
    events.push(event);
  }
  return events;
}

export async function summarizeThreadWithQuanty(threadId: string): Promise<QuantyThreadSummaryResult> {
  const outcome = await aiPost('/v1/ai/summarize-thread', { threadId: threadId.trim() });
  if (!outcome.ok) {
    return { ...outcome.failure, detectedOtp: outcome.failure.detectedOtp ?? null };
  }
  const parsed = outcome.parsed;
  if (
    !isRecord(parsed) ||
    parsed['ok'] !== true ||
    !Array.isArray(parsed['summaryBullets']) ||
    !Array.isArray(parsed['actionItems'])
  ) {
    return { ...unavailableFailure(), detectedOtp: null };
  }
  return {
    ok: true,
    summaryBullets: parsed['summaryBullets'].filter((item): item is string => typeof item === 'string'),
    actionItems: parsed['actionItems'].filter((item): item is string => typeof item === 'string'),
    detectedOtp: typeof parsed['detectedOtp'] === 'string' ? parsed['detectedOtp'] : null,
    detectedEvents: normalizeEvents(parsed['detectedEvents']),
  };
}

export async function assistDraftWithQuanty(input: DraftAssistInput): Promise<QuantyDraftAssistResult> {
  const payload: DraftAssistInput = {
    mode: input.mode,
    subject: input.subject,
    currentBody: input.currentBody,
    ...(input.replyContext ? { replyContext: input.replyContext } : {}),
    ...(input.customPrompt ? { customPrompt: input.customPrompt } : {}),
  };
  const outcome = await aiPost('/v1/ai/draft-assist', payload);
  if (!outcome.ok) return toPublicFailure(outcome.failure);
  const parsed = outcome.parsed;
  if (
    !isRecord(parsed) ||
    parsed['ok'] !== true ||
    typeof parsed['subject'] !== 'string' ||
    typeof parsed['body'] !== 'string' ||
    !parsed['body'].trim()
  ) {
    return unavailableFailure();
  }
  return { ok: true, subject: parsed['subject'], body: parsed['body'] };
}

export async function smartSearchWithQuanty(query: string): Promise<QuantySmartSearchResult> {
  const outcome = await aiPost('/v1/ai/smart-search', { query: query.trim() });
  if (!outcome.ok) return toPublicFailure(outcome.failure);
  const parsed = outcome.parsed;
  if (!isRecord(parsed) || parsed['ok'] !== true || typeof parsed['query'] !== 'string') {
    return unavailableFailure();
  }
  const result: QuantySmartSearchSuccess = { ok: true, query: parsed['query'] };
  if (typeof parsed['hasFiles'] === 'boolean') result.hasFiles = parsed['hasFiles'];
  if (typeof parsed['from'] === 'string' && parsed['from'].trim()) result.from = parsed['from'].trim();
  if (typeof parsed['afterDate'] === 'string' && parsed['afterDate'].trim()) result.afterDate = parsed['afterDate'].trim();
  if (typeof parsed['beforeDate'] === 'string' && parsed['beforeDate'].trim()) result.beforeDate = parsed['beforeDate'].trim();
  return result;
}

export interface QuantyChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export type QuantyIntent = 'today' | 'cleanup' | 'meeting' | 'reply-file';

export interface QuantyChatInput {
  messages: QuantyChatMessage[];
  activeThreadId?: string;
  module?: string;
  intent?: QuantyIntent;
  timeZone?: string;
  accountId?: string;
}

export interface QuantyBrief {
  timeZone: string;
  unread: number | null;
  flagged: number | null;
  meetings: number | null;
}

export interface QuantyCleanupCandidate {
  threadId: string;
  subject: string;
  sender: string;
  lastMessageAt: string;
}

export interface QuantyChatSource {
  kind: 'thread' | 'event' | 'file' | 'person';
  id: string;
  title: string;
  subtitle?: string;
  /** Event start (ISO-8601), when known. */
  start?: string;
  /** Calendar id for event sources, when known. */
  calendarId?: string;
  /** Thread id for mail attachment file sources. */
  threadId?: string;
  contentType?: string;
  hasContent?: boolean;
  email?: string;
}

export interface QuantyDraftRecipient {
  email: string;
  name?: string;
  personId?: string;
}

export interface QuantyChatDraft {
  to?: string;
  recipients?: QuantyDraftRecipient[];
  subject: string;
  body: string;
}

/** Prefer server-grounded typed recipients, falling back to valid addresses in legacy `to`. */
export function draftToAddresses(draft: Pick<QuantyChatDraft, 'to' | 'recipients'>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const email = raw.trim().replace(/^<|>$/g, '');
    const key = email.toLowerCase();
    if (!email || !isValidEmail(email) || seen.has(key)) return;
    seen.add(key);
    out.push(email);
  };
  if (Array.isArray(draft.recipients) && draft.recipients.length > 0) {
    for (const r of draft.recipients) {
      if (r && typeof r.email === 'string') push(r.email);
    }
    if (out.length > 0) return out;
  }
  if (typeof draft.to === 'string') {
    for (const part of draft.to.split(/[,;\n]/)) push(part);
  }
  return out;
}

export interface QuantyChatSuccess {
  ok: true;
  reply: string;
  sources: QuantyChatSource[];
  draft?: QuantyChatDraft;
  detectedEvents: QuantyDetectedEvent[];
  detectedOtp: string | null;
  searchQuery?: string;
  followUps: string[];
  intent?: QuantyIntent;
  brief?: QuantyBrief;
  candidates?: QuantyCleanupCandidate[];
  approvalId?: string;
}

export type QuantyChatResult = QuantyChatSuccess | QuantyAiFailure;

function isIntent(value: unknown): value is QuantyIntent {
  return value === 'today' || value === 'cleanup' || value === 'meeting' || value === 'reply-file';
}

function validZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || /^[+-]/.test(value.trim())) return undefined;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value.trim() });
    return value.trim();
  } catch {
    return undefined;
  }
}

function briefCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function cleanupCandidates(items: unknown[]): QuantyCleanupCandidate[] {
  const seen = new Set<string>();
  const candidates: QuantyCleanupCandidate[] = [];
  for (const row of items) {
    if (!isRecord(row)) continue;
    const { threadId, subject, sender, lastMessageAt } = row;
    if (typeof threadId !== 'string' || !threadId.trim() || threadId !== threadId.trim() || seen.has(threadId)) continue;
    if (typeof subject !== 'string' || typeof sender !== 'string' ||
        typeof lastMessageAt !== 'string' || !Number.isFinite(Date.parse(lastMessageAt))) continue;
    seen.add(threadId);
    candidates.push({ threadId, subject, sender, lastMessageAt });
  }
  return candidates;
}

export async function chatWithQuanty(input: QuantyChatInput, signal?: AbortSignal): Promise<QuantyChatResult> {
  // Whitelist text only, even when a caller passes richer UI turns. Never serialize picker state.
  const messages = input.messages.slice(-20).map(({ role, content }) => ({
    role, content: content.trim().slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''),
  }));
  if (messages.at(-1)?.role !== 'user' || messages.some((m) => !m.content || (m.role !== 'user' && m.role !== 'assistant'))) {
    return { ok: false, code: 'INVALID_MESSAGES', message: 'Enter a message for Quanty.', retryAfter: null };
  }
  const timeZone = validZone(input.timeZone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const payload: QuantyChatInput = {
    messages,
    ...(input.activeThreadId ? { activeThreadId: input.activeThreadId } : {}),
    ...(input.module ? { module: input.module } : {}),
    ...(isIntent(input.intent) ? { intent: input.intent } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(input.accountId?.trim() ? { accountId: input.accountId.trim() } : {}),
  };
  const outcome = await aiPost('/v1/ai/chat', payload, signal);
  if (!outcome.ok) return toPublicFailure(outcome.failure);
  const parsed = outcome.parsed;
  if (!isRecord(parsed) || parsed['ok'] !== true || typeof parsed['reply'] !== 'string' || !parsed['reply'].trim()) {
    return unavailableFailure();
  }

  const intent = isIntent(parsed.intent) ? parsed.intent : payload.intent;
  const brief = isRecord(parsed.brief) ? parsed.brief : undefined;
  const zone = validZone(brief?.timeZone);
  const candidates = intent === 'cleanup' && Array.isArray(parsed.candidates)
    ? cleanupCandidates(parsed.candidates) : undefined;
  const sources: QuantyChatSource[] = [];
  const seen = new Set<string>();
  if (Array.isArray(parsed['sources'])) {
    for (const item of parsed['sources']) {
      if (!isRecord(item)) continue;
      const kind = item['kind'];
      if (kind !== 'thread' && kind !== 'event' && kind !== 'file' && kind !== 'person') continue;
      if (typeof item['id'] !== 'string' || !item['id'].trim()) continue;
      if (typeof item['title'] !== 'string' || !item['title'].trim()) continue;
      const key = `${kind}:${item.id.trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push({
        kind,
        id: item['id'].trim(),
        title: item['title'].trim(),
        ...(typeof item['subtitle'] === 'string' && item['subtitle'].trim() ? { subtitle: item['subtitle'].trim() } : {}),
        ...(kind === 'event' && typeof item.start === 'string' && Number.isFinite(Date.parse(item.start)) ? { start: item.start.trim() } : {}),
        ...(kind === 'event' && typeof item.calendarId === 'string' && item.calendarId.trim() ? { calendarId: item.calendarId.trim() } : {}),
        ...(kind === 'file' && typeof item.threadId === 'string' && item.threadId.trim() ? { threadId: item.threadId.trim() } : {}),
        ...(kind === 'file' && typeof item.contentType === 'string' && item.contentType.trim() ? { contentType: item.contentType.trim() } : {}),
        ...(kind === 'file' && typeof item.hasContent === 'boolean' ? { hasContent: item.hasContent } : {}),
        ...(kind === 'person' && typeof item.email === 'string' && item.email.trim() ? { email: item.email.trim() } : {}),
      });
    }
  }

  let draft: QuantyChatDraft | undefined;
  if (isRecord(parsed['draft']) && typeof parsed['draft']['body'] === 'string' && parsed['draft']['body'].trim()) {
    const rawRecipients = parsed['draft']['recipients'];
    const recipients: QuantyDraftRecipient[] = [];
    const seenRecipients = new Set<string>();
    if (Array.isArray(rawRecipients)) {
      for (const entry of rawRecipients) {
        if (!isRecord(entry) || typeof entry['email'] !== 'string') continue;
        const email = entry['email'].trim();
        const key = email.toLowerCase();
        if (!isValidEmail(email) || seenRecipients.has(key)) continue;
        seenRecipients.add(key);
        recipients.push({
          email,
          ...(typeof entry['name'] === 'string' && entry['name'].trim() ? { name: entry['name'].trim() } : {}),
          ...(typeof entry['personId'] === 'string' && entry['personId'].trim() ? { personId: entry['personId'].trim() } : {}),
        });
      }
    }
    draft = {
      ...(typeof parsed['draft']['to'] === 'string' && parsed['draft']['to'].trim()
        ? { to: parsed['draft']['to'].trim() }
        : {}),
      ...(recipients.length > 0 ? { recipients } : {}),
      subject: typeof parsed['draft']['subject'] === 'string' ? parsed['draft']['subject'].trim() : '',
      body: parsed['draft']['body'].trim(),
    };
  }

  const followUps = Array.isArray(parsed['followUps'])
    ? parsed['followUps'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 3)
    : [];

  return {
    ok: true,
    reply: parsed['reply'].trim(),
    ...(intent ? { intent } : {}),
    ...(brief && zone ? { brief: {
      timeZone: zone, unread: briefCount(brief.unread), flagged: briefCount(brief.flagged), meetings: briefCount(brief.meetings),
    } } : {}),
    ...(candidates ? { candidates } : {}),
    ...(candidates && typeof parsed.approvalId === 'string' && parsed.approvalId.trim()
      ? { approvalId: parsed.approvalId.trim() } : {}),
    sources,
    ...(draft ? { draft } : {}),
    detectedEvents: normalizeEvents(parsed['detectedEvents']),
    detectedOtp: typeof parsed['detectedOtp'] === 'string' && parsed['detectedOtp'].trim() ? parsed['detectedOtp'].trim() : null,
    ...(typeof parsed['searchQuery'] === 'string' && parsed['searchQuery'].trim()
      ? { searchQuery: parsed['searchQuery'].trim() }
      : {}),
    followUps,
  };
}

export interface QuantyCleanupResult {
  ok: true;
  archived: string[];
  skipped: string[];
}

export async function archiveQuantyCleanup(input: { approvalId: string; threadIds: string[] }): Promise<QuantyCleanupResult> {
  const { approvalId, threadIds } = input;
  const requested = new Set(threadIds);
  if (!approvalId.trim() || !requested.size || requested.size !== threadIds.length || threadIds.some((id) => !id.trim())) {
    throw new ApiError('Select messages from a current preview.', 400, 'INVALID_SELECTION');
  }
  const result = await request<QuantyCleanupResult>('/v1/ai/cleanup/archive', {
    method: 'POST', body: { approvalId, threadIds, confirm: true },
  });
  // An unexpected id must never become a target of Undo.
  if (result?.ok !== true || !Array.isArray(result.archived) || !Array.isArray(result.skipped) ||
      ![...result.archived, ...result.skipped].every((id) => requested.delete(id)) || requested.size) {
    throw new ApiError('Could not verify the archive result.', 502, 'INVALID_ARCHIVE_RESULT');
  }
  return { ok: true, archived: result.archived, skipped: result.skipped };
}
