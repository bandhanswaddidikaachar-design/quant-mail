import { apiClient } from './api-client';

export interface AiFailure {
  ok: false;
  code: 'AI_UNAVAILABLE' | 'AI_QUOTA_EXCEEDED' | string;
  message: string;
  retryAfter: number | null;
}

export interface AiDetectedEvent {
  title: string;
  dateHint: string;
  startDate?: string;
}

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

export interface QuantyChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface QuantyChatSource {
  kind: 'thread' | 'event' | 'file' | string;
  id: string;
  title: string;
  subtitle?: string;
}

export interface QuantyChatDraft {
  to?: string;
  subject: string;
  body: string;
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
}

export type QuantyChatResult = QuantyChatSuccess | AiFailure;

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

export async function chatWithQuanty(params: {
  messages: QuantyChatMessage[];
  activeThreadId?: string;
  module?: string;
}): Promise<QuantyChatResult> {
  const body: Record<string, unknown> = { messages: params.messages };
  if (params.activeThreadId) {
    body.activeThreadId = params.activeThreadId;
  }
  if (params.module) {
    body.module = params.module;
  }
  return apiClient.call<QuantyChatResult>('/v1/ai/chat', {
    method: 'POST',
    body,
  });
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
