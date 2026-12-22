import type { SendPayload } from '@/lib/api';
import type { QuantyChatSource, QuantyCleanupCandidate, QuantyIntent } from '@/lib/api-ai';
import { isValidEmail } from '@/lib/api-compose';
import { moveThread } from '@/lib/api-mail';
import { callMcpTool } from '@/lib/api-mcp';
import type { SuiteModule, SuiteTarget } from '@/lib/app-shell';
import { utcToZoned, zonedToUtc } from '../calendar/cal-utils';

export const SHORTCUTS: { label: string; prompt: string; intent: QuantyIntent }[] = [
  { label: 'Today', prompt: 'Show me today’s brief', intent: 'today' },
  { label: 'Clean up inbox', prompt: 'Preview inbox cleanup', intent: 'cleanup' },
  { label: 'Meeting with…', prompt: 'Schedule a meeting', intent: 'meeting' },
  { label: 'Reply with file', prompt: 'Reply with a file', intent: 'reply-file' },
];

export const SETTINGS = [
  ['general-quanty-mcp', 'Quanty & MCP'], ['account-accounts', 'Accounts'],
  ['general-appearance', 'Appearance'], ['mail-swipe', 'Swipe actions'],
] as const;

export function sourceDestination(source: QuantyChatSource): { module: SuiteModule; target: SuiteTarget } | null {
  const { kind, id, title, start, calendarId } = source;
  if (!id.trim()) return null;
  switch (kind) {
    case 'thread': return { module: 'mail', target: { kind: 'mail', threadId: id } };
    case 'person': return { module: 'people', target: { kind, id, name: title } };
    case 'file': return { module: 'files', target: { kind, id, name: title } };
    case 'event':
      if (!start || !Number.isFinite(Date.parse(start)) || !calendarId?.trim()) return null;
      return { module: 'calendar', target: { kind, id, title, start, calendarId } };
  }
}

/** The calendar editor normalizes DST gaps; a review must not silently change a requested time. */
export function meetingWindow(date: string, time: string, duration: string, timeZone: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      !/^\d{1,4}$/.test(duration) || Number(duration) < 1 || Number(duration) > 1440 || !timeZone) return null;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
    const start = zonedToUtc(date, time, timeZone);
    const local = utcToZoned(start, timeZone);
    if (local.date !== date || local.time !== time) return null;
    const end = new Date(start.getTime() + Number(duration) * 60_000);
    return { start: start.toISOString(), end: end.toISOString(), timeZone };
  } catch {
    return null;
  }
}

export interface EventDetails {
  title: string;
  start: string;
  end: string;
  timeZone: string;
}

export function savedMeeting(event: unknown, reviewed: EventDetails) {
  if (!event || typeof event !== 'object') return null;
  const row = event as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id.trim()) return null;
  const rawStart = row.start ?? row.occurrenceStart;
  const rawEnd = row.end ?? row.occurrenceEnd;
  const start = typeof rawStart === 'string' && Number.isFinite(Date.parse(rawStart)) ? rawStart : reviewed.start;
  const end = typeof rawEnd === 'string' && Date.parse(rawEnd) > Date.parse(start) ? rawEnd : reviewed.end;
  const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : reviewed.title;
  const calendarId = typeof row.calendarId === 'string' ? row.calendarId.trim() : '';
  return { id: row.id.trim(), calendarId, title, start, end, timeZone: reviewed.timeZone };
}

/** Whitelist the reviewed fields: creating an event must never add attendees or send an invitation. */
export async function createReviewedMeeting(reviewed: EventDetails) {
  const { title, start, end, timeZone } = reviewed;
  const outcome = await callMcpTool<{ event?: unknown }>('calendar_create_event', {
    title, start, end, timeZone, description: 'Added from Quanty',
  });
  return outcome.ok ? savedMeeting(outcome.data?.event, reviewed) : null;
}

export function meetingLabel(range: Pick<EventDetails, 'start' | 'end' | 'timeZone'>): string {
  const format = new Intl.DateTimeFormat(undefined, {
    timeZone: range.timeZone, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'shortOffset',
  });
  return `${format.format(new Date(range.start))} – ${format.format(new Date(range.end))} (${range.timeZone})`;
}

export function invitationDraft(
  event: ReturnType<typeof savedMeeting>, email: string | undefined, body: string, accountId?: string,
): SendPayload | null {
  if (!event?.id || !email || !isValidEmail(email) || !body.trim()) return null;
  return {
    accountId, to: [email.trim()], subject: `Invitation: ${event.title}`, body: `${body.trim()}\n\n${meetingLabel(event)}`,
  };
}

export function cleanupSelection(approvalId: string | undefined, candidates: QuantyCleanupCandidate[], selected: string[]) {
  if (!approvalId?.trim() || !selected.length || new Set(selected).size !== selected.length) return null;
  const shown = new Set(candidates.map((row) => row.threadId));
  if (!selected.every((id) => id.trim() && shown.has(id))) return null;
  return { approvalId, threadIds: selected };
}

export async function restoreArchived(ids: string[], signal: AbortSignal): Promise<string[]> {
  const failed: string[] = [];
  for (const id of ids) {
    signal.throwIfAborted();
    try {
      await moveThread(id, 'INBOX');
    } catch {
      failed.push(id);
    }
  }
  return failed;
}

export function draftIdOf(draft: unknown): string | undefined {
  if (!draft || typeof draft !== 'object') return undefined;
  const row = draft as Record<string, unknown>;
  for (const id of [row.draftId, row.id]) {
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return undefined;
}
