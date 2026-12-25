import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';
import { executeQuantMailMcpTool, type McpExecutionDeps } from '../src/mcp-server.js';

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

  it('saves calendar_create_event attendees without notifying them and returns an unsent REQUEST invitation draft', async () => {
    const url = await startServer();
    const alice = await signup(url, 'aliceinvite');
    const call = async (id: number, name: string, args: Record<string, unknown>) =>
      (await (
        await postJson(url, '/mcp', { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, alice.token)
      ).json()) as { result: { isError: boolean; structuredContent: Record<string, any> } };

    const start = '2027-03-10T09:30:00.000Z';
    const end = '2027-03-10T10:00:00.000Z';
    const created = await call(1, 'calendar_create_event', {
      title: 'Roadmap sync',
      start,
      end,
      timeZone: 'Asia/Kolkata',
      attendees: [{ email: 'Priya@Example.com', name: 'Priya' }, 'priya@example.com', { email: alice.email }],
    });
    expect(created.result.isError).toBe(false);
    const { event, invitationDraft } = created.result.structuredContent;
    expect(event.attendees.map((a: { email: string }) => a.email)).toEqual(['priya@example.com', alice.email]);
    expect(invitationDraft.draftId).toBeTruthy();
    expect(invitationDraft.to.map((a: string | { address: string }) => (typeof a === 'string' ? a : a.address))).toEqual([
      'priya@example.com',
    ]);
    expect(invitationDraft.subject).toBe('Invitation: Roadmap sync');
    expect(invitationDraft.body).toContain('Asia/Kolkata');
    const ics = invitationDraft.attachments?.[0];
    expect(ics?.filename).toBe('invite.ics');
    expect(ics?.contentType).toContain('method=REQUEST');
    if (ics?.contentBase64) {
      const unfolded = Buffer.from(ics.contentBase64, 'base64').toString('utf8').replace(/\r\n[ \t]/g, '');
      expect(unfolded).toContain('METHOD:REQUEST');
      expect(unfolded).toMatch(/ATTENDEE[^\r\n]*mailto:priya@example\.com/i);
    }

    // The draft is real and editable, and nothing was sent.
    const draftGet = await fetch(`${url}/v1/mail/drafts/${encodeURIComponent(invitationDraft.draftId)}`, {
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(draftGet.status).toBe(200);
    const sent = (await (
      await fetch(`${url}/v1/mail/threads?folder=SENT`, { headers: { authorization: `Bearer ${alice.token}` } })
    ).json()) as { threads?: unknown[] };
    expect(sent.threads ?? []).toHaveLength(0);

    const optOut = await call(2, 'calendar_create_event', {
      title: 'No draft',
      start,
      end,
      attendees: ['sam@example.com'],
      invitationDraft: false,
    });
    expect(optOut.result.isError).toBe(false);
    expect(optOut.result.structuredContent.invitationDraft).toBeUndefined();
    expect(optOut.result.structuredContent.event.attendees).toHaveLength(1);

    const solo = await call(3, 'calendar_create_event', { title: 'Focus', start, end });
    expect(solo.result.structuredContent.invitationDraft).toBeUndefined();

    const badAttendee = await call(4, 'calendar_create_event', { title: 'Bad', start, end, attendees: ['not-an-email'] });
    expect(badAttendee.result.isError).toBe(true);
    expect(badAttendee.result.structuredContent.error.code).toBe('INVALID_ATTENDEES');
  });

  it('creates the invitation draft from a linked external accountId without UNAUTHORIZED_FROM_ALIAS', async () => {
    const url = await startServer();
    const alice = await signup(url, 'aliceextcal');
    const linkRes = await postJson(
      url,
      '/v1/accounts',
      {
        provider: 'CUSTOM_IMAP',
        email: 'alice.work@example.org',
        displayName: 'Alice Work',
        credentials: {
          imapHost: 'imap.example.org',
          imapPort: 993,
          smtpHost: 'smtp.example.org',
          smtpPort: 465,
          username: 'alice.work@example.org',
          password: 'test-app-password',
        },
      },
      alice.token,
    );
    expect(linkRes.status).toBe(201);
    const linked = (await linkRes.json()) as { account: { accountId: string; email: string } };
    const created = (await (
      await postJson(
        url,
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'calendar_create_event',
            arguments: {
              title: 'Client kickoff',
              start: '2027-04-02T14:00:00.000Z',
              end: '2027-04-02T14:30:00.000Z',
              timeZone: 'UTC',
              accountId: linked.account.accountId,
              attendees: [{ email: 'client@example.net', name: 'Client' }],
            },
          },
        },
        alice.token,
      )
    ).json()) as { result: { isError: boolean; structuredContent: Record<string, any> } };
    expect(created.result.isError).toBe(false);
    const { event, invitationDraft, invitationDraftError } = created.result.structuredContent;
    expect(invitationDraftError).toBeUndefined();
    expect(event.attendees.map((a: { email: string }) => a.email)).toEqual(['client@example.net']);
    expect(invitationDraft.draftId).toBeTruthy();
    expect(invitationDraft.accountId).toBe(linked.account.accountId);
    expect(invitationDraft.from).toContain('alice.work@example.org');
    expect(invitationDraft.to).toEqual(['client@example.net']);
    expect(invitationDraft.attachments?.[0]?.filename).toBe('invite.ics');
  });

  it('validates mail_create_draft recipients and forwards attachments within the 20 MiB cap', async () => {
    const url = await startServer();
    const alice = await signup(url, 'alicedraftv');
    const call = async (id: number, args: Record<string, unknown>) =>
      (await (
        await postJson(url, '/mcp', { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'mail_create_draft', arguments: args } }, alice.token)
      ).json()) as { result: { isError: boolean; structuredContent: Record<string, any> } };

    const bad = await call(1, { to: ['Robert'], subject: 'x', body: 'y' });
    expect(bad.result.isError).toBe(true);
    expect(bad.result.structuredContent.error.code).toBe('INVALID_RECIPIENTS');
    const notArray = await call(2, { to: 'bob@example.com', subject: 'x', body: 'y' });
    expect(notArray.result.structuredContent.error.code).toBe('INVALID_RECIPIENTS');

    const ok = await call(3, {
      to: ['Bob <bob@example.com>'],
      subject: 'Invoice',
      body: 'Attached.',
      attachments: [{ filename: 'invoice.pdf', contentType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4').toString('base64') }],
    });
    expect(ok.result.isError).toBe(false);
    expect(ok.result.structuredContent.draft.attachments?.[0]?.filename).toBe('invoice.pdf');

    const badB64 = await call(4, { to: ['bob@example.com'], attachments: [{ filename: 'a.bin', contentBase64: '***' }] });
    expect(badB64.result.structuredContent.error.code).toBe('INVALID_ATTACHMENT');
    // Oversized payloads never reach the tool: the MCP HTTP body limit (2 MiB) rejects them first,
    // and the tool's own 20 MiB decoded cap (assertAttachmentsWithinLimit) backs it up for in-process callers.
    const tooBigRes = await postJson(
      url,
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'mail_create_draft',
          arguments: { to: ['bob@example.com'], attachments: [{ filename: 'big.bin', contentBase64: 'A'.repeat(3 * 1024 * 1024) }] },
        },
      },
      alice.token,
    );
    expect(tooBigRes.status).toBe(413);
    const drafts = (await (
      await fetch(`${url}/v1/mail/drafts`, { headers: { authorization: `Bearer ${alice.token}` } })
    ).json()) as { total: number };
    expect(drafts.total).toBe(1);
  });

  it('keeps the saved calendar event and returns invitationDraftError when the invitation draft fails', async () => {
    const savedEvent = {
      id: 'ev_1',
      ownerId: 'owner_1',
      calendarId: 'cal_1',
      title: 'Design review',
      start: '2027-03-10T09:30:00.000Z',
      end: '2027-03-10T10:00:00.000Z',
      timeZone: 'UTC',
      isAllDay: false,
      attendees: [{ email: 'priya@example.com', type: 'required', response: 'none' }],
      organizer: { email: 'alice@quantmail.in' },
    };
    const deps = {
      calendarRoutes: {
        listCalendars: () => [{ id: 'cal_1' }],
        createEvent: () => savedEvent,
        eventIcs: () => 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      },
      resolveOutboundIdentity: () => ({ accountId: 'acc_1', from: 'alice@quantmail.in' }),
      inbox: {
        createDraft: () => {
          throw Object.assign(new Error('Draft storage full'), { code: 'DRAFT_STORAGE_FULL' });
        },
      },
    } as unknown as McpExecutionDeps;
    const outcome = await executeQuantMailMcpTool(deps, 'owner_1', 'calendar_create_event', {
      title: 'Design review',
      start: savedEvent.start,
      end: savedEvent.end,
      attendees: ['priya@example.com'],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({
      event: savedEvent,
      invitationDraftError: { code: 'DRAFT_STORAGE_FULL', message: 'Draft storage full' },
    });
  });

  it('enforces the 20 MiB decoded attachment cap inside mail_create_draft without creating a draft', async () => {
    let created = 0;
    const deps = {
      resolveOutboundIdentity: () => ({ accountId: 'acc_1', from: 'me@quantmail.in' }),
      inbox: { createDraft: () => { created += 1; return { draftId: 'dft_1' }; } },
    } as unknown as McpExecutionDeps;
    const big = 'A'.repeat(Math.ceil((20 * 1024 * 1024 + 3) / 3) * 4);
    await expect(
      executeQuantMailMcpTool(deps, 'owner_1', 'mail_create_draft', { to: ['bob@example.com'], attachments: [{ filename: 'big.bin', contentBase64: big }] }),
    ).rejects.toMatchObject({ code: 'ATTACHMENTS_TOO_LARGE', statusCode: 413 });
    expect(created).toBe(0);
    const ok = await executeQuantMailMcpTool(deps, 'owner_1', 'mail_create_draft', {
      to: ['bob@example.com'],
      attachments: [{ filename: 'ok.bin', contentBase64: 'A'.repeat(4 * 5_000_000) }],
    });
    expect(ok.ok).toBe(true);
    expect(created).toBe(1);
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
