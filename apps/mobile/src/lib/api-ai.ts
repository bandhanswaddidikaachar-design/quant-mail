import { apiClient } from './api-client';
import { meetingRequest, meetingResult, type MeetingAttendee, type MeetingEvent, type MeetingResult } from './quanty-actions';
import {
  cleanupRequest, normalizeQuantyChat, quantyRequest, verifiedCleanup,
  type AiDetectedEvent, type AiFailure, type QuantyChatInput, type QuantyChatResult,
  type QuantyCleanupResult, type QuantyCleanupSelection,
} from './quanty-chat';

export type {
  AiDetectedEvent, AiFailure, QuantyBrief, QuantyChatDraft, QuantyChatInput, QuantyChatMessage,
  QuantyChatResult, QuantyChatSource, QuantyChatSuccess, QuantyCleanupCandidate, QuantyCleanupResult,
  QuantyCleanupSelection, QuantyDraftRecipient, QuantyIntent,
} from './quanty-chat';

export interface ThreadSummarySuccess {
  ok: true;
  summaryBullets: string[];
  actionItems: string[];
  detectedOtp: string | null;
  detectedEvents: AiDetectedEvent[];
}

export type ThreadSummaryResult =
  | ThreadSummarySuccess
  | (AiFailure & { detectedOtp?: string | null });

export interface AccountProviderInfo {
  id: string;
  label: string;
  provider: string;
  oauthEnabled: boolean;
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
  appPasswordUrl?: string;
}

export interface SmartSearchResult {
  ok: true;
  query: string;
  hasFiles?: boolean;
  from?: string;
  afterDate?: string;
  beforeDate?: string;
}

export async function summarizeThreadWithQuanty(threadId: string): Promise<ThreadSummaryResult> {
  return apiClient.call<ThreadSummaryResult>('/v1/ai/summarize-thread', {
    method: 'POST',
    body: { threadId },
  });
}

export async function chatWithQuanty(
  params: QuantyChatInput,
  options: { signal?: AbortSignal } = {},
): Promise<QuantyChatResult> {
  const body = quantyRequest(params);
  if (!body) return { ok: false, code: 'INVALID_MESSAGES', message: 'Enter a message for Quanty.', retryAfter: null };
  const response = await apiClient.call<unknown>('/v1/ai/chat', { method: 'POST', body, signal: options.signal });
  return normalizeQuantyChat(response, body.intent);
}

export async function archiveQuantyCleanup(selection: QuantyCleanupSelection): Promise<QuantyCleanupResult> {
  const body = cleanupRequest(selection);
  const response = await apiClient.call<unknown>('/v1/ai/cleanup/archive', { method: 'POST', body });
  return verifiedCleanup(response, body.threadIds);
}

let rpcId = 0;

export async function createQuantyMeeting(
  event: MeetingEvent, attendees: MeetingAttendee[] = [], accountId?: string,
): Promise<MeetingResult> {
  const body = meetingRequest(event, ++rpcId, attendees, accountId);
  const response = await apiClient.call<unknown>('/mcp', { method: 'POST', body });
  return meetingResult(response, body.id);
}

export async function buildSmartSearchWithQuanty(query: string): Promise<SmartSearchResult | AiFailure> {
  return apiClient.call<SmartSearchResult | AiFailure>('/v1/ai/smart-search', {
    method: 'POST',
    body: { query },
  });
}

export async function getAccountProviders(): Promise<AccountProviderInfo[]> {
  const response = await apiClient.call<{ providers?: AccountProviderInfo[] }>('/v1/accounts/providers', {
    method: 'GET',
  });
  return Array.isArray(response?.providers) ? response.providers : [];
}
