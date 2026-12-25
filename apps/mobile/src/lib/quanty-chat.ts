/** Wire boundary for native Quanty. UI turns, selections and file content never go back as history. */
export type QuantyIntent = 'today' | 'cleanup' | 'meeting' | 'reply-file';

export interface QuantyChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface QuantyChatInput {
  messages: QuantyChatMessage[];
  activeThreadId?: string;
  module?: string;
  intent?: QuantyIntent;
  timeZone?: string;
  accountId?: string;
}

export interface QuantyChatSource {
  kind: 'thread' | 'event' | 'file' | 'person';
  id: string;
  title: string;
  subtitle?: string;
  start?: string;
  calendarId?: string;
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
  /** Typed, validated recipients. Prefer these over `to`. */
  recipients?: QuantyDraftRecipient[];
  subject: string;
  body: string;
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

export interface AiDetectedEvent {
  title: string;
  dateHint: string;
  startDate?: string;
}

export interface AiFailure {
  ok: false;
  code: string;
  message: string;
  retryAfter: number | null;
}

export interface QuantyChatSuccess {
  ok: true;
  reply: string;
  sources: QuantyChatSource[];
  draft?: QuantyChatDraft;
  detectedEvents: AiDetectedEvent[];
  detectedOtp: string | null;
  searchQuery?: string;
  followUps: string[];
  intent?: QuantyIntent;
  brief?: QuantyBrief;
  candidates?: QuantyCleanupCandidate[];
  approvalId?: string;
}

export type QuantyChatResult = QuantyChatSuccess | AiFailure;
export interface QuantyCleanupSelection { approvalId: string; threadIds: string[] }
export interface QuantyCleanupResult { ok: true; archived: string[]; skipped: string[] }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && text(value) === value;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isIntent(value: unknown): value is QuantyIntent {
  return value === 'today' || value === 'cleanup' || value === 'meeting' || value === 'reply-file';
}

function validZone(value: unknown): string | undefined {
  const zone = text(value);
  if (!zone || !/^[a-z]/i.test(zone)) return undefined;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

export function deviceTimeZone(): string | undefined {
  try {
    return validZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return undefined;
  }
}

export function quantyRequest(input: QuantyChatInput): QuantyChatInput | null {
  const messages = input.messages.slice(-20).map(({ role, content }) => ({
    role, content: (text(content) ?? '').slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''),
  }));
  if (messages[messages.length - 1]?.role !== 'user' ||
      messages.some((m) => !m.content || (m.role !== 'user' && m.role !== 'assistant'))) return null;
  const timeZone = validZone(input.timeZone) ?? deviceTimeZone();
  return {
    messages,
    ...(input.activeThreadId ? { activeThreadId: input.activeThreadId } : {}),
    ...(input.module ? { module: input.module } : {}),
    ...(isIntent(input.intent) ? { intent: input.intent } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(input.accountId?.trim() ? { accountId: input.accountId.trim() } : {}),
  };
}

function sourcesFrom(value: unknown): QuantyChatSource[] {
  const sources: QuantyChatSource[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(value)) return sources;
  for (const row of value) {
    if (!record(row)) continue;
    const { kind } = row;
    const id = text(row.id);
    const title = text(row.title);
    if (kind !== 'thread' && kind !== 'event' && kind !== 'file' && kind !== 'person') continue;
    if (!id || !title || seen.has(`${kind}:${id}`)) continue;
    seen.add(`${kind}:${id}`);
    const source: QuantyChatSource = { kind, id, title, subtitle: text(row.subtitle) };
    if (kind === 'event') {
      const start = text(row.start);
      if (start && Number.isFinite(Date.parse(start))) source.start = start;
      source.calendarId = text(row.calendarId);
    } else if (kind === 'file') {
      source.threadId = text(row.threadId);
      source.contentType = text(row.contentType);
      if (typeof row.hasContent === 'boolean') source.hasContent = row.hasContent;
    } else if (kind === 'person') {
      source.email = text(row.email);
    }
    sources.push(source);
  }
  return sources;
}

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** Keep only well-formed, distinct addresses. A malformed or repeated entry is dropped, never repaired. */
export function draftRecipients(value: unknown): QuantyDraftRecipient[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: QuantyDraftRecipient[] = [];
  for (const row of value.slice(0, 50)) {
    if (!record(row)) continue;
    const email = text(row.email);
    if (!email || !EMAIL.test(email) || seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    const name = text(row.name);
    const personId = text(row.personId);
    out.push({ email, ...(name ? { name } : {}), ...(personId ? { personId } : {}) });
  }
  return out;
}

/** Addresses a draft should open with: typed recipients first, the legacy comma list otherwise. */
export function draftToAddresses(draft: { to?: string; recipients?: QuantyDraftRecipient[] }): string[] {
  if (draft.recipients?.length) return draft.recipients.map((r) => r.email);
  return draftRecipients((draft.to ?? '').split(',').map((part) => ({ email: part.trim().replace(/^.*<([^>]+)>$/, '$1') })))
    .map((r) => r.email);
}

function cleanupCandidates(rows: unknown[]): QuantyCleanupCandidate[] {
  const seen = new Set<string>();
  const candidates: QuantyCleanupCandidate[] = [];
  for (const row of rows) {
    if (!record(row)) continue;
    const { threadId, subject, sender, lastMessageAt } = row;
    if (!validId(threadId) || seen.has(threadId) || typeof subject !== 'string' || typeof sender !== 'string' ||
        typeof lastMessageAt !== 'string' || !Number.isFinite(Date.parse(lastMessageAt))) continue;
    seen.add(threadId);
    candidates.push({ threadId, subject, sender, lastMessageAt });
  }
  return candidates;
}

export function normalizeQuantyChat(raw: unknown, requested?: QuantyIntent): QuantyChatResult {
  const row = record(raw) ? raw : {};
  const reply = text(row.reply);
  if (row.ok !== true || !reply) {
    const code = row.ok === false ? text(row.code) : undefined;
    return {
      ok: false, code: code ?? 'AI_UNAVAILABLE', retryAfter: count(row.retryAfter),
      message: code === 'AI_QUOTA_EXCEEDED' ? 'Quanty daily limit reached.' : 'Quanty is temporarily unavailable.',
    };
  }
  const intent = isIntent(row.intent) ? row.intent : requested;
  const detectedEvents: AiDetectedEvent[] = [];
  if (Array.isArray(row.detectedEvents)) {
    for (const item of row.detectedEvents) {
      if (!record(item)) continue;
      const title = text(item.title);
      if (title) detectedEvents.push({ title, dateHint: text(item.dateHint) ?? '', startDate: text(item.startDate) });
    }
  }
  const followUps = Array.isArray(row.followUps)
    ? row.followUps.map(text).filter((q): q is string => !!q) : [];
  const result: QuantyChatSuccess = {
    ok: true, reply, intent, detectedEvents, sources: sourcesFrom(row.sources),
    detectedOtp: text(row.detectedOtp) ?? null, searchQuery: text(row.searchQuery),
    followUps: [...new Set(followUps)].slice(0, 3),
  };
  if (record(row.draft)) {
    const body = text(row.draft.body);
    if (body) {
      const recipients = draftRecipients(row.draft.recipients);
      result.draft = {
        body, subject: text(row.draft.subject) ?? '', to: text(row.draft.to),
        ...(recipients.length ? { recipients } : {}),
      };
    }
  }
  if (record(row.brief)) {
    const { unread, flagged, meetings } = row.brief;
    const timeZone = validZone(row.brief.timeZone);
    if (timeZone) result.brief = { timeZone, unread: count(unread), flagged: count(flagged), meetings: count(meetings) };
  }
  if (intent === 'cleanup' && Array.isArray(row.candidates)) {
    result.candidates = cleanupCandidates(row.candidates);
    if (validId(row.approvalId)) result.approvalId = row.approvalId;
  }
  return result;
}

export function cleanupRequest({ approvalId, threadIds }: QuantyCleanupSelection) {
  if (!validId(approvalId) || !Array.isArray(threadIds) || !threadIds.length || threadIds.length > 100 ||
      !threadIds.every(validId) || new Set(threadIds).size !== threadIds.length) {
    throw new Error('Select threads from a current preview.');
  }
  return { approvalId, threadIds: [...threadIds], confirm: true as const };
}

/** Only an exact partition of the selection is safe to offer for Undo. */
export function verifiedCleanup(raw: unknown, requested: string[]): QuantyCleanupResult {
  const remaining = new Set(requested);
  if (!record(raw) || raw.ok !== true || !Array.isArray(raw.archived) || !Array.isArray(raw.skipped) ||
      ![...raw.archived, ...raw.skipped].every((id) => remaining.delete(id)) || remaining.size) {
    throw new Error('Could not verify the archive result.');
  }
  return { ok: true, archived: raw.archived, skipped: raw.skipped };
}
