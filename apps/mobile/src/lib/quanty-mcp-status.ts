/**
 * Connection status shown in the Quanty sheet. Pure (no React Native), so vitest can load it.
 *
 * Honest by construction. GET /mcp is a PUBLIC manifest (server.ts: "GET /mcp manifest is public"),
 * so a successful read proves the QuantMail MCP server is reachable and lists its tools, not that
 * this user's session can call them; the label therefore says "Reachable", never "Connected".
 * A thrown request is "offline", a 401/403 is "signed out", anything that does not look like a
 * manifest is "unknown". Nothing here reads, stores or returns a key.
 */

export type McpState = 'idle' | 'checking' | 'reachable' | 'offline' | 'signed-out' | 'unknown';

export interface McpStatus {
  state: McpState;
  /** Number of tools in the manifest when reachable. */
  tools: number | null;
  /** Short user-facing line. */
  label: string;
}

export const MCP_IDLE: McpStatus = { state: 'idle', tools: null, label: '' };
export const MCP_CHECKING: McpStatus = { state: 'checking', tools: null, label: 'Checking connection\u2026' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Status for a manifest response body. */
export function statusFromManifest(body: unknown): McpStatus {
  if (!isRecord(body) || !Array.isArray(body.tools)) {
    return { state: 'unknown', tools: null, label: 'Connection unknown' };
  }
  const tools = body.tools.length;
  if (tools === 0) return { state: 'unknown', tools: 0, label: 'MCP reachable, no tools listed' };
  return {
    state: 'reachable',
    tools,
    label: tools === 1 ? 'MCP reachable \u00b7 1 tool' : `MCP reachable \u00b7 ${tools} tools`,
  };
}

/** Status for a failed request. `status` is the HTTP status when there was a response. */
export function statusFromError(error: unknown): McpStatus {
  const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
  if (status === 401 || status === 403) {
    return { state: 'signed-out', tools: null, label: 'Sign in again to use Quanty tools' };
  }
  if (status !== undefined) {
    return { state: 'unknown', tools: null, label: 'Connection unknown' };
  }
  return { state: 'offline', tools: null, label: 'Offline. Check your connection.' };
}

/**
 * One check per sheet open: a second request only starts after the first settled and the sheet was
 * closed and opened again.
 */
export function shouldCheckMcp(input: { open: boolean; checkedThisOpen: boolean; inFlight: boolean }): boolean {
  return input.open && !input.checkedThisOpen && !input.inFlight;
}

/** Accessible description for the status chip. */
export function mcpAccessibilityLabel(status: McpStatus): string {
  if (status.state === 'idle' || status.state === 'checking') return 'Checking Quanty connection';
  return `Quanty connection: ${status.label}`;
}

/** The chip is tappable only when a retry or a settings visit can help. */
export function mcpChipAction(status: McpStatus): 'retry' | 'settings' | 'none' {
  if (status.state === 'offline' || status.state === 'unknown') return 'retry';
  if (status.state === 'signed-out') return 'settings';
  return 'none';
}
