import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

const activeServers: QuantMailServerInstance[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
});

async function startServer(): Promise<string> {
  const app = createQuantMailServer({ requireAuth: true });
  activeServers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return url;
}

const postJson = (url: string, path: string, body: unknown, token?: string) =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

async function signup(url: string, handle: string): Promise<{ token: string; userId: string; email: string }> {
  const recEmail = `${handle}@example.com`;
  const start = (await (await postJson(url, '/v1/auth/signup/start', { email: recEmail })).json()) as { code: string };
  const verify = (await (await postJson(url, '/v1/auth/signup/verify', { email: recEmail, code: start.code })).json()) as {
    verificationToken: string;
  };
  const res = await postJson(url, '/v1/auth/signup/complete', {
    verificationToken: verify.verificationToken,
    handle,
    displayName: handle,
    password: 'Correct-Horse-Battery-Staple-2026',
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { token: string; user: { id: string; email: string } };
  return { token: json.token, userId: json.user.id, email: `${handle}@quantmail.in` };
}

describe('QuantMail Streamable HTTP MCP Server (2025-03-26)', () => {
  it('keeps GET /mcp public with 11 tools and protects POST /mcp with auth and scope checks', async () => {
    const url = await startServer();

    const manifestRes = await fetch(`${url}/mcp`);
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as {
      protocolVersion: string;
      transport: string;
      tools: Array<{ name: string }>;
      resources: Array<{ uri: string }>;
      prompts: Array<{ name: string }>;
    };
    expect(manifest.protocolVersion).toBe('2025-03-26');
    expect(manifest.transport).toBe('streamable-http');
    expect(manifest.tools).toHaveLength(11);
    expect(manifest.resources).toHaveLength(3);
    expect(manifest.prompts).toHaveLength(3);

    const unauth = await postJson(url, '/mcp', {
      jsonrpc: '2.0',
      id: '_probe',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hermes-probe', version: '0.1' } },
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain('Bearer');

    const alice = await signup(url, 'alicemcp');
    const sendKeyRes = await postJson(url, '/v1/api-keys', { name: 'Send Only', permission: 'sending_access' }, alice.token);
    expect(sendKeyRes.status).toBe(201);
    const sendKey = (await sendKeyRes.json()) as { token: string };

    const denied = await postJson(url, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, sendKey.token);
    expect(denied.status).toBe(403);

    const fullKeyRes = await postJson(url, '/v1/api-keys', { name: 'Quanty Full', permission: 'full_access' }, alice.token);
    expect(fullKeyRes.status).toBe(201);
    const fullKey = (await fullKeyRes.json()) as { token: string };

    const init = await postJson(
      url,
      '/mcp',
      {
        jsonrpc: '2.0',
        id: '_probe',
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hermes-probe', version: '0.1' } },
      },
      fullKey.token,
    );
    expect(init.status).toBe(200);
    expect(init.headers.get('mcp-protocol-version')).toBe('2025-03-26');
    const initJson = (await init.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(initJson.result.protocolVersion).toBe('2025-03-26');
    expect(initJson.result.serverInfo.name).toBe('quant-mail');

    const notif = await postJson(url, '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, fullKey.token);
    expect(notif.status).toBe(202);

    const ping = await postJson(url, '/mcp', { jsonrpc: '2.0', id: 2, method: 'ping' }, fullKey.token);
    expect(ping.status).toBe(200);
    expect(((await ping.json()) as { result: unknown }).result).toEqual({});
  });

  it('serves tools/list, resources/read (no secrets), prompts/list, prompts/get, and pins owners on tools/call', async () => {
    const url = await startServer();
    const alice = await signup(url, 'alicemcp2');
    const bob = await signup(url, 'bobmcp2');

    // Bob creates a private contact and event; Alice must never see them even if she passes Bob's ownerId.
    const bobContact = await postJson(
      url,
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'people_create_contact', arguments: { displayName: 'Bob Secret Contact' } },
      },
      bob.token,
    );
    expect(bobContact.status).toBe(200);

    const aliceContact = await postJson(
      url,
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'people_create_contact', arguments: { ownerId: bob.userId, displayName: 'Alice Contact' } },
      },
      alice.token,
    );
    expect(aliceContact.status).toBe(200);

    const aliceSearch = (await (
      await postJson(
        url,
        '/mcp',
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'people_search', arguments: { ownerId: bob.userId } } },
        alice.token,
      )
    ).json()) as { result: { isError: boolean; structuredContent: { contacts: Array<{ displayName: string }> } } };
    expect(aliceSearch.result.isError).toBe(false);
    expect(aliceSearch.result.structuredContent.contacts.map((c) => c.displayName)).toEqual(['Alice Contact']);

    // Calendar create + list + resource read
    const now = Date.now();
    const createEv = (await (
      await postJson(
        url,
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'calendar_create_event',
            arguments: {
              title: 'MCP Sync',
              start: new Date(now + 3600_000).toISOString(),
              end: new Date(now + 7200_000).toISOString(),
            },
          },
        },
        alice.token,
      )
    ).json()) as { result: { isError: boolean } };
    expect(createEv.result.isError).toBe(false);

    const listEv = (await (
      await postJson(url, '/mcp', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'calendar_list_events', arguments: {} } }, alice.token)
    ).json()) as { result: { isError: boolean; structuredContent: { total: number } } };
    expect(listEv.result.isError).toBe(false);
    expect(listEv.result.structuredContent.total).toBe(1);

    // Mail draft + files_list + resources + prompts
    const draftRes = (await (
      await postJson(
        url,
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'mail_create_draft',
            arguments: { ownerId: bob.userId, to: ['team@example.com'], subject: 'Hello', body: 'World' },
          },
        },
        alice.token,
      )
    ).json()) as { result: { isError: boolean; structuredContent: { draft: { ownerId: string } } } };
    expect(draftRes.result.isError).toBe(false);
    expect(draftRes.result.structuredContent.draft.ownerId).toBe(alice.userId);

    const filesRes = (await (
      await postJson(url, '/mcp', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'files_list', arguments: {} } }, alice.token)
    ).json()) as { result: { isError: boolean; structuredContent: { files: unknown[]; total: number } } };
    expect(filesRes.result.isError).toBe(false);
    expect(filesRes.result.structuredContent.total).toBe(0);

    for (const uri of ['quantmail://inbox/summary', 'quantmail://calendar/upcoming', 'quantmail://profile/me']) {
      const readRes = (await (
        await postJson(url, '/mcp', { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri } }, alice.token)
      ).json()) as { result: { contents: Array<{ text: string }> } };
      expect(readRes.result.contents[0]?.text).toBeTruthy();
      if (uri === 'quantmail://profile/me') {
        expect(readRes.result.contents[0]?.text).not.toMatch(/password|secret|encrypted|hash/i);
      }
    }

    const promptRes = (await (
      await postJson(url, '/mcp', { jsonrpc: '2.0', id: 9, method: 'prompts/get', params: { name: 'morning_briefing' } }, alice.token)
    ).json()) as { result: { messages: Array<{ role: string }> } };
    expect(promptRes.result.messages.length).toBeGreaterThan(0);

    // Non-destructive guard on mail_update_thread
    const badMove = (await (
      await postJson(
        url,
        '/mcp',
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'mail_update_thread', arguments: { threadId: 't_1', folder: 'TRASH' } } },
        alice.token,
      )
    ).json()) as { result: { isError: boolean; structuredContent: { error: { code: string } } } };
    expect(badMove.result.isError).toBe(true);
    expect(badMove.result.structuredContent.error.code).toBe('INVALID_FOLDER');
  });

  it('runs end-to-end fail-closed mail_send approval queue via /v1/mcp/approvals', async () => {
    const url = await startServer();
    const alice = await signup(url, 'aliceapr');
    const bob = await signup(url, 'bobapr');

    // Attempt mail_send without grant -> fails closed & records pending approval card
    const denied = (await (
      await postJson(
        url,
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'mail_send',
            arguments: { to: [bob.email], subject: 'Approved Send', body: 'Hello Bob' },
          },
        },
        alice.token,
      )
    ).json()) as {
      result: {
        isError: boolean;
        structuredContent: { error: { code: string }; approvalCard: { approvalId: string } };
      };
    };
    expect(denied.result.isError).toBe(true);
    expect(denied.result.structuredContent.error.code).toBe('APPROVAL_REQUIRED');
    const approvalId = denied.result.structuredContent.approvalCard.approvalId;

    // Bob cannot see Alice's pending approvals
    const bobList = (await (
      await fetch(`${url}/v1/mcp/approvals`, { headers: { authorization: `Bearer ${bob.token}` } })
    ).json()) as { pending: unknown[] };
    expect(bobList.pending).toHaveLength(0);

    // Alice sees and approves her pending request
    const aliceList = (await (
      await fetch(`${url}/v1/mcp/approvals`, { headers: { authorization: `Bearer ${alice.token}` } })
    ).json()) as { pending: Array<{ approvalId: string }> };
    expect(aliceList.pending.map((p) => p.approvalId)).toContain(approvalId);

    const approveRes = await postJson(url, '/v1/mcp/approvals', { approvalId }, alice.token);
    expect(approveRes.status).toBe(201);
    const { grant } = (await approveRes.json()) as { grant: { approvalGrantId: string } };

    // Calling mail_send with grant succeeds once
    const sent = (await (
      await postJson(
        url,
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'mail_send',
            arguments: {
              to: [bob.email],
              subject: 'Approved Send',
              body: 'Hello Bob',
              approvalGrantId: grant.approvalGrantId,
            },
          },
        },
        alice.token,
      )
    ).json()) as { result: { isError: boolean } };
    expect(sent.result.isError).toBe(false);

    // Replay of consumed single-use grant fails closed
    const replay = (await (
      await postJson(
        url,
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'mail_send',
            arguments: {
              to: [bob.email],
              subject: 'Approved Send Replay',
              body: 'Should fail',
              approvalGrantId: grant.approvalGrantId,
            },
          },
        },
        alice.token,
      )
    ).json()) as { result: { isError: boolean; structuredContent: { error: { code: string } } } };
    expect(replay.result.isError).toBe(true);
    expect(replay.result.structuredContent.error.code).toBe('APPROVAL_REQUIRED');
  });
});
