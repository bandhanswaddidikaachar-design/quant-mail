/**
 * Client for QuantMail's Streamable HTTP MCP 2025-03-26 endpoint (/mcp) and
 * fail-closed approval queue (/v1/mcp/approvals).
 */
import { apiBase, clearSession, getSessionToken, request, UNAUTHORIZED_EVENT } from '@/lib/api';

export interface McpToolSummary {
  name: string;
  category: 'read' | 'write' | 'destructive';
  riskLevel: 'read' | 'write' | 'destructive';
  approvalRequired: boolean;
  requiredScopes: string[];
  description: string;
}

export interface McpManifest {
  service: string;
  protocolVersion: string;
  transport?: string;
  endpoint: string;
  invokeEndpoint: string;
  tools: McpToolSummary[];
  resources?: Array<{ uri: string; name: string; description: string; mimeType: string }>;
  prompts?: Array<{ name: string; description: string }>;
}

export interface McpRpcOutcome<T = unknown> {
  ok: boolean;
  status: number;
  latencyMs: number;
  protocolVersion: string | null;
  result?: T;
  error?: { code: number; message: string };
}

export interface McpPendingApproval {
  approvalId: string;
  ownerId: string;
  toolName: string;
  service: string;
  riskLevel: 'destructive';
  summary: string;
  argumentsPreview: Record<string, unknown>;
  issuedAt: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'denied';
  approvalGrantId?: string;
}

export interface McpActiveGrant {
  approvalGrantId: string;
  toolName: string;
  ownerId: string;
  approvedBy: string;
  issuedAt: string;
  expiresAt: string;
  singleUse: boolean;
  usedAt: string | null;
  revoked: boolean;
}

export async function fetchMcpManifest(): Promise<McpManifest> {
  const res = await fetch(`${apiBase()}/mcp`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`MCP manifest unavailable (HTTP ${res.status})`);
  }
  return (await res.json()) as McpManifest;
}

let rpcSeq = 1;

export async function mcpJsonRpc<T = unknown>(
  method: string,
  params?: Record<string, unknown>,
): Promise<McpRpcOutcome<T>> {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  };
  const token = getSessionToken();
  if (token) headers['authorization'] = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(`${apiBase()}/mcp`, {
      method: 'POST',
      headers,
      cache: 'no-store',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcSeq++,
        method,
        ...(params ? { params } : {}),
      }),
    });
  } catch {
    const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
      ok: false,
      status: 0,
      latencyMs: Math.round(end - started),
      protocolVersion: null,
      error: { code: -32000, message: 'Network error reaching QuantMail MCP endpoint.' },
    };
  }

  const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const latencyMs = Math.max(1, Math.round(end - started));
  const protocolVersion = res.headers.get('mcp-protocol-version');

  if (res.status === 401) {
    if (token && typeof window !== 'undefined') {
      clearSession();
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
    return {
      ok: false,
      status: 401,
      latencyMs,
      protocolVersion,
      error: { code: -32001, message: 'Sign in required' },
    };
  }

  const text = await res.text().catch(() => '');
  if (!text) {
    return { ok: res.ok, status: res.status, latencyMs, protocolVersion };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      status: res.status,
      latencyMs,
      protocolVersion,
      error: { code: -32700, message: 'Invalid JSON returned from MCP endpoint.' },
    };
  }

  if (parsed['error'] && typeof parsed['error'] === 'object') {
    const err = parsed['error'] as { code?: number; message?: string };
    return {
      ok: false,
      status: res.status,
      latencyMs,
      protocolVersion,
      error: { code: err.code ?? -32603, message: err.message ?? 'MCP request failed.' },
    };
  }

  return {
    ok: res.ok,
    status: res.status,
    latencyMs,
    protocolVersion,
    result: parsed['result'] as T,
  };
}

export async function callMcpTool<T = unknown>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: true; data: T; latencyMs: number } | { ok: false; message: string; code?: string; latencyMs: number }> {
  const outcome = await mcpJsonRpc<{
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
  }>('tools/call', { name, arguments: args });

  if (!outcome.ok || !outcome.result) {
    return {
      ok: false,
      message: outcome.error?.message ?? 'MCP tool call failed.',
      latencyMs: outcome.latencyMs,
    };
  }

  if (outcome.result.isError) {
    const sc = outcome.result.structuredContent as { error?: { code?: string; message?: string } } | undefined;
    return {
      ok: false,
      code: sc?.error?.code,
      message: sc?.error?.message ?? `MCP tool ${name} returned an error.`,
      latencyMs: outcome.latencyMs,
    };
  }

  return {
    ok: true,
    data: outcome.result.structuredContent as T,
    latencyMs: outcome.latencyMs,
  };
}

export async function listMcpApprovals(): Promise<{ pending: McpPendingApproval[]; grants: McpActiveGrant[] }> {
  const data = await request<{ pending?: McpPendingApproval[]; grants?: McpActiveGrant[] }>('/v1/mcp/approvals');
  return {
    pending: Array.isArray(data?.pending) ? data.pending : [],
    grants: Array.isArray(data?.grants) ? data.grants : [],
  };
}

export async function approveMcpRequest(input: {
  approvalId?: string;
  toolName?: string;
  ttlMs?: number;
}): Promise<{ grant: McpActiveGrant; request?: McpPendingApproval }> {
  return request<{ grant: McpActiveGrant; request?: McpPendingApproval }>('/v1/mcp/approvals', {
    method: 'POST',
    body: input,
  });
}

export async function revokeMcpApproval(id: string): Promise<void> {
  await request(`/v1/mcp/approvals/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
