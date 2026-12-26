'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
  type ApiKeyRecord,
  type CreateApiKeyResult,
} from '@/lib/api';
import {
  approveMcpRequest,
  fetchMcpManifest,
  listMcpApprovals,
  mcpJsonRpc,
  revokeMcpApproval,
  type McpActiveGrant,
  type McpManifest,
  type McpPendingApproval,
} from '@/lib/api-mcp';
import { errorMessage } from '@/lib/api-settings';
import { LoadError, Loading, Segment } from './parts';

type ConfigTab = 'yaml' | 'cli' | 'json';

interface SelfTestState {
  status: 'idle' | 'running' | 'ok' | 'error';
  message?: string;
}

const MCP_ENDPOINT = 'https://quantmail.in/mcp';

function formatExpiry(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const mins = Math.max(0, Math.round((ms - Date.now()) / 60_000));
  if (mins <= 1) return 'Expires in <1 min';
  return `Expires in ${mins} min`;
}

export default function QuantyMcpPage({ showToast }: { showToast: (text: string, kind?: 'ok' | 'error') => void }) {
  const [manifest, setManifest] = useState<McpManifest | null>(null);
  const [manifestError, setManifestError] = useState<string | null>(null);

  const [keys, setKeys] = useState<ApiKeyRecord[] | null>(null);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [keyLabel, setKeyLabel] = useState('Quanty MCP');
  const [creatingKey, setCreatingKey] = useState(false);
  const [freshKey, setFreshKey] = useState<CreateApiKeyResult | null>(null);
  const [revokingKeyId, setRevokingKeyId] = useState<string | null>(null);

  const [pending, setPending] = useState<McpPendingApproval[]>([]);
  const [grants, setGrants] = useState<McpActiveGrant[]>([]);
  const [approvalsLoading, setApprovalsLoading] = useState(false);
  const [approvalsError, setApprovalsError] = useState<string | null>(null);
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  const [latestGrantId, setLatestGrantId] = useState<string | null>(null);

  const [configTab, setConfigTab] = useState<ConfigTab>('yaml');
  const [selfTest, setSelfTest] = useState<SelfTestState>({ status: 'idle' });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const endpointUrl = useMemo(() => {
    if (typeof window !== 'undefined' && /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(window.location.origin)) {
      return `${window.location.origin}/mcp`;
    }
    return MCP_ENDPOINT;
  }, []);

  const loadManifest = useCallback(async () => {
    setManifestError(null);
    try {
      setManifest(await fetchMcpManifest());
    } catch (err) {
      setManifestError(errorMessage(err, 'Could not load MCP manifest.'));
    }
  }, []);

  const loadKeys = useCallback(async () => {
    setKeysError(null);
    try {
      const list = await listApiKeys();
      setKeys(list.filter((k) => !k.revokedAt));
    } catch (err) {
      setKeysError(errorMessage(err, 'Could not load API keys.'));
    }
  }, []);

  const loadApprovals = useCallback(async () => {
    setApprovalsLoading(true);
    setApprovalsError(null);
    try {
      const data = await listMcpApprovals();
      setPending(data.pending);
      setGrants(data.grants);
    } catch (err) {
      setApprovalsError(errorMessage(err, 'Could not load approvals queue.'));
    } finally {
      setApprovalsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadManifest();
    void loadKeys();
    void loadApprovals();
  }, [loadApprovals, loadKeys, loadManifest]);

  const copyText = useCallback(async (id: string, value: string, label = 'Copied') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(id);
      showToast(label);
      window.setTimeout(() => setCopiedKey((cur) => (cur === id ? null : cur)), 1600);
    } catch {
      showToast('Could not copy to clipboard.', 'error');
    }
  }, [showToast]);

  const runSelfTest = useCallback(async () => {
    setSelfTest({ status: 'running' });
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const init = await mcpJsonRpc<{ protocolVersion?: string }>('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'quantmail-web-selftest', version: '1.0' },
    });
    if (!init.ok) {
      setSelfTest({ status: 'error', message: init.error?.message || 'MCP initialize failed.' });
      return;
    }
    const [toolsRes, resRes] = await Promise.all([
      mcpJsonRpc<{ tools?: unknown[] }>('tools/list'),
      mcpJsonRpc<{ resources?: unknown[] }>('resources/list'),
    ]);
    if (!toolsRes.ok || !resRes.ok) {
      setSelfTest({
        status: 'error',
        message: toolsRes.error?.message || resRes.error?.message || 'MCP discovery failed.',
      });
      return;
    }
    const totalMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started));
    const toolCount = Array.isArray(toolsRes.result?.tools) ? toolsRes.result.tools.length : 0;
    const resCount = Array.isArray(resRes.result?.resources) ? resRes.result.resources.length : 0;
    setSelfTest({
      status: 'ok',
      message: `Connected · ${toolCount} tools · ${resCount} resources · ${totalMs} ms`,
    });
  }, []);

  const generateKey = useCallback(async () => {
    setCreatingKey(true);
    try {
      const created = await createApiKey({
        name: keyLabel.trim() || 'Quanty MCP',
        scope: 'full_access',
      });
      setFreshKey(created);
      showToast('Quanty MCP key created');
      void loadKeys();
    } catch (err) {
      showToast(errorMessage(err, 'Could not create API key.'), 'error');
    } finally {
      setCreatingKey(false);
    }
  }, [keyLabel, loadKeys, showToast]);

  const handleRevokeKey = useCallback(async (keyId: string) => {
    setRevokingKeyId(keyId);
    try {
      await revokeApiKey(keyId);
      setKeys((cur) => (cur ?? []).filter((k) => k.keyId !== keyId));
      if (freshKey?.id === keyId) setFreshKey(null);
      showToast('API key revoked');
    } catch (err) {
      showToast(errorMessage(err, 'Could not revoke API key.'), 'error');
    } finally {
      setRevokingKeyId(null);
    }
  }, [freshKey?.id, showToast]);

  const handleApprove = useCallback(async (approvalId: string) => {
    setApprovalBusy(approvalId);
    try {
      const res = await approveMcpRequest({ approvalId });
      setLatestGrantId(res.grant.approvalGrantId);
      showToast('Approved — single-use grant issued');
      await loadApprovals();
    } catch (err) {
      showToast(errorMessage(err, 'Could not approve request.'), 'error');
    } finally {
      setApprovalBusy(null);
    }
  }, [loadApprovals, showToast]);

  const handleDenyOrRevoke = useCallback(async (id: string) => {
    setApprovalBusy(id);
    try {
      await revokeMcpApproval(id);
      if (latestGrantId === id) setLatestGrantId(null);
      showToast('Removed');
      await loadApprovals();
    } catch (err) {
      showToast(errorMessage(err, 'Could not remove item.'), 'error');
    } finally {
      setApprovalBusy(null);
    }
  }, [latestGrantId, loadApprovals, showToast]);

  const tokenPlaceholder = freshKey?.token ?? '<YOUR_QUANTMAIL_API_KEY>';
  const configSnippet = useMemo(() => {
    if (configTab === 'yaml') {
      return [
        'mcp_servers:',
        '  quantmail:',
        `    url: ${endpointUrl}`,
        '    headers:',
        `      Authorization: "Bearer ${tokenPlaceholder}"`,
        '    enabled: true',
      ].join('\n');
    }
    if (configTab === 'cli') {
      return [
        `quanty mcp add quantmail \\`,
        `  --url "${endpointUrl}" \\`,
        `  --header "Authorization: Bearer ${tokenPlaceholder}"`,
      ].join('\n');
    }
    return JSON.stringify(
      {
        mcpServers: {
          quantmail: {
            url: endpointUrl,
            headers: {
              Authorization: `Bearer ${tokenPlaceholder}`,
            },
          },
        },
      },
      null,
      2,
    );
  }, [configTab, endpointUrl, tokenPlaceholder]);

  return (
    <div className="qm-mcp-page">
      <div className="qm-mcp-hero">
        <div className="qm-mcp-hero-head">
          <span className="qm-quanty-badge" aria-hidden>
            <Sparkles size={16} />
          </span>
          <div className="qs-row-text">
            <div className="qs-row-title">Streamable HTTP MCP Endpoint</div>
            <div className="qs-row-desc">
              MCP {manifest?.protocolVersion ?? '2025-03-26'} · JSON-RPC 2.0 · Owner-pinned
            </div>
          </div>
          <span className="qs-status ok">Active</span>
        </div>

        <div className="qm-mcp-endpoint-row">
          <code className="qm-mcp-endpoint mono">{endpointUrl}</code>
          <button
            type="button"
            className="qs-btn sm"
            onClick={() => void copyText('endpoint', endpointUrl, 'Endpoint copied')}
          >
            {copiedKey === 'endpoint' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
            Copy URL
          </button>
        </div>

        <div className="qs-actions">
          <button
            type="button"
            className="qs-btn primary"
            disabled={selfTest.status === 'running'}
            onClick={() => void runSelfTest()}
          >
            {selfTest.status === 'running' ? <Loader2 size={14} className="qs-spin" aria-hidden /> : <ShieldCheck size={14} aria-hidden />}
            Test MCP Connection
          </button>
          <a
            href="https://quanty.quantrinity.in/"
            target="_blank"
            rel="noopener noreferrer"
            className="qs-btn"
          >
            Open Quanty
            <ExternalLink size={14} aria-hidden />
          </a>
        </div>

        {selfTest.status === 'ok' ? (
          <div className="qs-banner ok qm-mcp-test-ok" role="status">
            <ShieldCheck aria-hidden />
            <span>{selfTest.message}</span>
          </div>
        ) : null}
        {selfTest.status === 'error' ? (
          <div className="qs-banner error" role="alert">
            <ShieldAlert aria-hidden />
            <span>{selfTest.message}</span>
          </div>
        ) : null}
      </div>

      <h3 className="qs-section-title">Connect Quanty (1-Click Key &amp; Config)</h3>
      <div className="qs-panel">
        <div className="qs-inline qm-mcp-key-row">
          <input
            className="qs-input"
            aria-label="MCP key label"
            placeholder="Quanty MCP"
            value={keyLabel}
            maxLength={64}
            onChange={(e) => setKeyLabel(e.target.value)}
          />
          <button
            type="button"
            className="qs-btn primary"
            disabled={creatingKey}
            onClick={() => void generateKey()}
          >
            {creatingKey ? <Loader2 size={14} className="qs-spin" aria-hidden /> : <KeyRound size={14} aria-hidden />}
            Generate Quanty MCP Key
          </button>
        </div>

        {freshKey ? (
          <div className="qm-mcp-new-key">
            <div className="qs-row-desc">Shown once — copy and save this key in Quanty right away:</div>
            <div className="qm-mcp-endpoint-row">
              <code className="mono">{freshKey.token}</code>
              <button
                type="button"
                className="qs-btn sm"
                onClick={() => void copyText('fresh-key', freshKey.token, 'API key copied')}
              >
                {copiedKey === 'fresh-key' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                Copy Key
              </button>
            </div>
          </div>
        ) : null}

        <div className="qm-mcp-config-head">
          <Segment<ConfigTab>
            label="Config format"
            value={configTab}
            onChange={setConfigTab}
            options={[
              { value: 'yaml', label: 'Quanty YAML' },
              { value: 'cli', label: 'CLI' },
              { value: 'json', label: 'MCP JSON' },
            ]}
          />
          <button
            type="button"
            className="qs-btn sm"
            onClick={() => void copyText('config', configSnippet, 'Config copied')}
          >
            {copiedKey === 'config' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
            Copy Config
          </button>
        </div>
        <pre className="qm-mcp-pre mono">{configSnippet}</pre>

        {keysError ? <LoadError text={keysError} onRetry={() => void loadKeys()} /> : null}
        {!keys && !keysError ? <Loading text="Loading keys…" /> : null}
        {keys && keys.length > 0 ? (
          <table className="qs-table">
            <thead>
              <tr>
                <th>Key</th>
                <th>Scope</th>
                <th className="actions"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.keyId}>
                  <td>
                    <div>{k.name}</div>
                    <div className="qs-row-desc mono">{k.keyPrefix}…</div>
                  </td>
                  <td>
                    <span className="qs-status off">{k.permission === 'full_access' ? 'Full' : k.permission === 'sending_access' ? 'Send only' : 'Read and draft'}</span>
                  </td>
                  <td className="actions">
                    <button
                      type="button"
                      className="qs-btn sm danger"
                      disabled={revokingKeyId === k.keyId}
                      aria-label={`Revoke ${k.name}`}
                      onClick={() => void handleRevokeKey(k.keyId)}
                    >
                      <Trash2 size={13} aria-hidden />
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>

      <div className="qm-mcp-section-head">
        <h3 className="qs-section-title">Safety &amp; Approvals Queue</h3>
        <button
          type="button"
          className="qs-btn sm"
          disabled={approvalsLoading}
          onClick={() => void loadApprovals()}
        >
          <RefreshCw size={13} className={approvalsLoading ? 'qs-spin' : undefined} aria-hidden />
          Refresh
        </button>
      </div>
      <div className="qs-row-desc">
        Outbound <code>mail_send</code> calls fail closed until you approve a single-use grant here.
      </div>
      {approvalsError ? <LoadError text={approvalsError} onRetry={() => void loadApprovals()} /> : null}
      {latestGrantId ? (
        <div className="qs-banner ok" role="status">
          <Check aria-hidden />
          <span className="mono">{latestGrantId}</span>
          <button
            type="button"
            className="qs-btn sm"
            onClick={() => void copyText('grant', latestGrantId, 'Grant ID copied')}
          >
            Copy
          </button>
        </div>
      ) : null}
      {pending.length === 0 && grants.length === 0 ? (
        <div className="qs-empty">
          <ShieldCheck aria-hidden />
          <strong>No pending approvals</strong>
          When Quanty asks to send mail, the approval card appears here.
        </div>
      ) : null}
      {pending.map((item) => (
        <div className="qs-panel qm-mcp-approval-card" key={item.approvalId}>
          <div className="qs-panel-head">
            <h4>{item.summary}</h4>
            <span className="qs-status error">Approval Required</span>
          </div>
          <div className="qs-row-desc">
            Tool: <code className="mono">{item.toolName}</code> · {formatExpiry(item.expiresAt)}
          </div>
          <div className="qs-actions">
            <button
              type="button"
              className="qs-btn primary sm"
              disabled={approvalBusy === item.approvalId}
              onClick={() => void handleApprove(item.approvalId)}
            >
              Approve Once
            </button>
            <button
              type="button"
              className="qs-btn danger sm"
              disabled={approvalBusy === item.approvalId}
              onClick={() => void handleDenyOrRevoke(item.approvalId)}
            >
              Deny
            </button>
          </div>
        </div>
      ))}
      {grants.map((g) => (
        <div className="qs-row" key={g.approvalGrantId}>
          <div className="qs-row-text">
            <div className="qs-row-title mono">{g.approvalGrantId}</div>
            <div className="qs-row-desc">{g.toolName} · single-use · {formatExpiry(g.expiresAt)}</div>
          </div>
          <div className="qs-row-control">
            <button
              type="button"
              className="qs-btn sm"
              onClick={() => void copyText(g.approvalGrantId, g.approvalGrantId, 'Grant ID copied')}
            >
              Copy
            </button>
            <button
              type="button"
              className="qs-btn danger sm"
              disabled={approvalBusy === g.approvalGrantId}
              onClick={() => void handleDenyOrRevoke(g.approvalGrantId)}
            >
              Revoke
            </button>
          </div>
        </div>
      ))}

      <h3 className="qs-section-title">MCP Tool Catalog ({manifest?.tools.length ?? 0})</h3>
      {manifestError ? <LoadError text={manifestError} onRetry={() => void loadManifest()} /> : null}
      {!manifest && !manifestError ? <Loading text="Loading tool catalog…" /> : null}
      {manifest ? (
        <div className="qm-mcp-tools">
          {manifest.tools.map((tool) => (
            <div className="qm-mcp-tool-row" key={tool.name}>
              <div className="qm-mcp-tool-head">
                <code className="mono">{tool.name}</code>
                <span
                  className={`qs-status ${
                    tool.approvalRequired ? 'error' : tool.riskLevel === 'write' ? 'off' : 'ok'
                  }`}
                >
                  {tool.approvalRequired ? 'Approval Required' : tool.riskLevel === 'write' ? 'Write' : 'Read'}
                </span>
              </div>
              <div className="qs-row-desc">{tool.description}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
