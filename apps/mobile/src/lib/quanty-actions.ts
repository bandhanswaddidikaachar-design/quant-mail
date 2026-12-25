/** Read-only projections for Quanty's review cards. No native runtime or transport dependencies. */
export interface MeetingFields {
  title: string;
  date: string;
  time: string;
  duration: string;
}

export interface MeetingEvent {
  title: string;
  start: string;
  end: string;
  timeZone: string;
}

/** Interpret only an explicit wall-clock time in the displayed device zone, never a model hint. */
export function reviewMeeting(fields: MeetingFields, timeZone: string | undefined): MeetingEvent | null {
  const title = fields.title.trim();
  const minutes = Number(fields.duration);
  if (!title || !timeZone || !/^\d{4}-\d{2}-\d{2}$/.test(fields.date) || !/^\d{2}:\d{2}$/.test(fields.time) ||
      !/^\d+$/.test(fields.duration) || minutes < 1 || minutes > 1440) return null;
  const [year = 0, month = 0, day = 0] = fields.date.split('-').map(Number);
  const [hour = 0, minute = 0] = fields.time.split(':').map(Number);
  const start = new Date(year, month - 1, day, hour, minute);
  // Date otherwise silently rolls over impossible dates, 24:00 and DST gaps.
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day ||
      start.getHours() !== hour || start.getMinutes() !== minute) return null;
  return { title, start: start.toISOString(), end: new Date(start.getTime() + minutes * 60_000).toISOString(), timeZone };
}

export interface MeetingAttendee { name?: string; email: string }

/**
 * Attendees are saved on the event. Nothing is sent: the server turns them into an editable invitation
 * draft. Only validated, distinct addresses are forwarded, and no other field of `event` is.
 */
export function meetingRequest(
  { title, start, end, timeZone }: MeetingEvent, id: number, attendees: MeetingAttendee[] = [], accountId?: string,
) {
  const people = meetingContacts(attendees, '').map(({ email, name }) => ({ email, ...(name ? { name } : {}) }));
  return {
    jsonrpc: '2.0', id, method: 'tools/call',
    params: {
      name: 'calendar_create_event',
      arguments: {
        title, start, end, timeZone,
        ...(people.length ? { attendees: people, invitationDraft: true, ...(accountId?.trim() ? { accountId: accountId.trim() } : {}) } : {}),
      },
    },
  };
}

export interface MeetingResult {
  eventId: string;
  /** Set when the server saved an invitation draft. It was not sent. */
  invitationDraftId?: string;
  invitationDraftError?: string;
}

/** The event is confirmed by `meetingEventId`; the draft is reported separately so a draft failure never hides a saved event. */
export function meetingResult(raw: unknown, id: number): MeetingResult {
  const eventId = meetingEventId(raw, id);
  const data = (raw as { result?: { structuredContent?: { invitationDraft?: unknown; invitationDraftError?: unknown } } })
    .result?.structuredContent;
  const draft = data?.invitationDraft as { draftId?: unknown; id?: unknown } | null | undefined;
  const draftId = [draft?.draftId, draft?.id].find((value): value is string => typeof value === 'string' && !!value.trim());
  const failure = data?.invitationDraftError as { message?: unknown } | null | undefined;
  return {
    eventId,
    ...(draftId ? { invitationDraftId: draftId.trim() } : {}),
    ...(!draftId && failure ? {
      invitationDraftError: typeof failure.message === 'string' && failure.message.trim()
        ? failure.message.trim() : 'The invitation draft could not be saved.',
    } : {}),
  };
}

export function meetingEventId(raw: unknown, id: number): string {
  const rpc = raw as { id?: unknown; error?: unknown; result?: {
    isError?: boolean; structuredContent?: { event?: { id?: unknown }; error?: unknown };
  } } | null;
  const data = rpc?.result?.structuredContent;
  const eventId = data?.event?.id;
  if (rpc?.id !== id || rpc.error || rpc.result?.isError || data?.error || typeof eventId !== 'string' || !eventId.trim()) {
    throw new Error('Could not confirm the event. Check your calendar before trying again.');
  }
  return eventId.trim();
}

export interface MeetingContact { name?: string; email: string }

export function meetingContacts(rows: MeetingContact[], query: string): MeetingContact[] {
  const q = query.trim().toLowerCase();
  const seen = new Set<string>();
  const contacts: MeetingContact[] = [];
  for (const row of rows) {
    const email = typeof row?.email === 'string' ? row.email.trim() : '';
    const name = typeof row?.name === 'string' ? row.name.trim() : undefined;
    if (!email || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email) || seen.has(email.toLowerCase())) continue;
    if (q && !`${name ?? ''} ${email}`.toLowerCase().includes(q)) continue;
    seen.add(email.toLowerCase());
    contacts.push({ name, email });
  }
  return contacts;
}

/** Retry only unconfirmed moves. Never continue a previous session's Undo under a new account. */
export async function restoreArchived(
  archived: readonly string[],
  move: (id: string, folder: 'INBOX') => Promise<{ threadId: string; folder: string } | undefined>,
  isActive: () => boolean,
): Promise<string[]> {
  const remaining: string[] = [];
  for (const [index, id] of archived.entries()) {
    if (!isActive()) return [...remaining, ...archived.slice(index)];
    try {
      const thread = await move(id, 'INBOX');
      if (thread?.threadId !== id || thread.folder !== 'INBOX') remaining.push(id);
    } catch {
      remaining.push(id);
    }
  }
  return remaining;
}

interface ReplyMessage {
  threadId: string;
  accountId: string;
  messageId: string;
  inReplyTo?: string | null;
  references?: string[];
  from: unknown;
  replyTo?: unknown[];
  to: unknown[];
}

interface ReplyThread {
  threadId: string;
  subject: string;
  messages?: ReplyMessage[];
}

export interface ReplyHeaders {
  threadId: string;
  accountId: string;
  inReplyTo: string;
  references: string[];
  to: string[];
  cc: string[];
  subject: string;
}

function address(value: unknown): string {
  const raw = typeof value === 'string' ? value : (value as { address?: unknown } | null)?.address;
  return typeof raw === 'string' ? raw.trim() : '';
}

/** The server embeds messages in thread; legacy responses also supply them separately. */
export function replyHeaders(
  target: { threadId: string; accountId?: string },
  result: { thread: ReplyThread; messages?: ReplyMessage[] },
  accounts: { accountId: string; email: string }[],
): ReplyHeaders | null {
  const { thread, messages } = result;
  if (!target.threadId || thread?.threadId !== target.threadId) return null;
  const rows = messages?.length ? messages : thread.messages ?? [];
  const scoped = rows.filter((m) => m.threadId === target.threadId && (!target.accountId || m.accountId === target.accountId));
  const last = scoped[scoped.length - 1];
  if (!last?.messageId?.trim() || !last.accountId || !accounts.some((a) => a.accountId === last.accountId) ||
      typeof thread.subject !== 'string' || !address(last.from)) return null;
  const own = new Set(accounts.map((a) => a.email.trim().toLowerCase()));
  const sender = address(last.from);
  const recipients = own.has(sender.toLowerCase()) ? last.to : last.replyTo?.length ? last.replyTo : [sender];
  const seen = new Set(own);
  const to: string[] = [];
  for (const entry of recipients) {
    const email = address(entry);
    if (!email || seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    to.push(email);
  }
  if (!to.length) return null;
  const refs = (last.references ?? []).filter((ref) => typeof ref === 'string' && ref.trim() && ref !== last.messageId);
  if (!refs.length && last.inReplyTo?.trim() && last.inReplyTo !== last.messageId) refs.push(last.inReplyTo);
  return {
    threadId: target.threadId, accountId: last.accountId, inReplyTo: last.messageId,
    references: [...new Set(refs), last.messageId], to, cc: [],
    subject: /^\s*re\s*:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`,
  };
}

/** The file's origin thread is not the reply target. Only its opaque id goes into navigation. */
export function fileReply(headers: ReplyHeaders, file: { id: string; hasContent: boolean }, body: string) {
  if (file.hasContent !== true || !file.id?.trim() || !headers.threadId || !headers.accountId ||
      !headers.inReplyTo || !headers.references.includes(headers.inReplyTo) || !headers.to.length) return null;
  const { threadId, accountId, inReplyTo, references, to, cc, subject } = headers;
  return { threadId, accountId, inReplyTo, references, to, cc, subject, body, fileIds: [file.id] };
}
