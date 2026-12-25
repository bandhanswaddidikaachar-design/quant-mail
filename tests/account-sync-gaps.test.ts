import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MultiAccountSyncEngine,
  MultiAccountSyncError,
  isOAuthMailbox,
  publicMailAccount,
  type AccountCredentials,
  type ImapClientFactoryOptions,
  type ImapClientLike,
  type ImapFetchResult,
  type SmtpClientFactoryOptions,
  type SmtpClientLike,
  type SmtpOutboundMessage,
} from '../src/multi-account-sync.js';

const SECRET = 'hunter2-SECRET-pass';
const MASTER_KEY = 'a'.repeat(64);

const IMAP_CREDS: AccountCredentials = {
  imapHost: 'imap.example.test',
  smtpHost: 'smtp.example.test',
  username: 'alice@example.test',
  password: SECRET,
};

const RAW_MESSAGE = [
  'From: Bob <bob@example.test>',
  'To: alice@example.test',
  'Subject: Hello again',
  'Message-ID: <m1@example.test>',
  'Date: Tue, 01 Dec 2026 10:00:00 +0000',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Body text',
  '',
].join('\r\n');

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

function sysError(code: string): Error {
  return Object.assign(new Error(`connect ${code} 10.0.0.1:993`), { code });
}

interface ImapBehaviour {
  connect?: () => Promise<void>;
  login?: () => Promise<void>;
  fetched?: ImapFetchResult[];
}

function fakeImap(behaviour: ImapBehaviour = {}) {
  const calls: ImapClientFactoryOptions[] = [];
  const closed = { logout: 0, close: 0 };
  const factory = (options: ImapClientFactoryOptions): ImapClientLike => {
    calls.push(options);
    return {
      connect: behaviour.connect ?? (async () => undefined),
      login: behaviour.login ?? (async () => undefined),
      selectMailbox: async () => ({ exists: behaviour.fetched?.length ?? 0, uidValidity: 7 }),
      searchUids: async () => (behaviour.fetched ?? []).map((m) => m.uid),
      fetchMessages: async () => behaviour.fetched ?? [],
      logout: async () => {
        closed.logout += 1;
      },
      close: async () => {
        closed.close += 1;
      },
    };
  };
  return { factory, calls, closed };
}

function fakeSmtp(verify?: () => Promise<void>) {
  const calls: SmtpClientFactoryOptions[] = [];
  const sent: SmtpOutboundMessage[] = [];
  const factory = (options: SmtpClientFactoryOptions): SmtpClientLike => {
    calls.push(options);
    return {
      verify: verify ?? (async () => undefined),
      send: async (message) => {
        sent.push(message);
        return { messageId: message.messageId ?? '<x@example.test>', accepted: [...message.to], rejected: [], provider: 'smtp' };
      },
    };
  };
  return { factory, calls, sent };
}

function makeEngine(opts: {
  imap?: ReturnType<typeof fakeImap>;
  smtp?: ReturnType<typeof fakeSmtp>;
  fetchImpl?: typeof fetch;
} = {}) {
  return new MultiAccountSyncEngine({
    masterKey: MASTER_KEY,
    imapClientFactory: (opts.imap ?? fakeImap()).factory,
    smtpClientFactory: (opts.smtp ?? fakeSmtp()).factory,
    fetchImpl: opts.fetchImpl ?? (async () => {
      throw new Error('network disabled in tests');
    }),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('testAccountConnection', () => {
  it('reports ok for working IMAP and SMTP and uses the 8000 ms default timeout', async () => {
    const imap = fakeImap();
    const smtp = fakeSmtp();
    const engine = makeEngine({ imap, smtp });

    const result = await engine.testAccountConnection({ credentials: IMAP_CREDS });

    expect(result).toEqual({ imap: { ok: true }, smtp: { ok: true } });
    expect(imap.calls[0]?.timeoutMs).toBe(8000);
    expect(smtp.calls[0]?.timeoutMs).toBe(8000);
    expect(imap.closed.logout).toBe(1);
    expect(engine.listAccounts()).toHaveLength(0);
  });

  it('maps a hung connection to *_TIMEOUT within the requested budget', async () => {
    const imap = fakeImap({ connect: () => never<void>() });
    const smtp = fakeSmtp(() => never<void>());
    const engine = makeEngine({ imap, smtp });

    const started = Date.now();
    const result = await engine.testAccountConnection({ credentials: IMAP_CREDS, timeoutMs: 40 });
    const elapsed = Date.now() - started;

    expect(result.imap).toEqual({ ok: false, error: 'IMAP_TIMEOUT' });
    expect(result.smtp).toEqual({ ok: false, error: 'SMTP_TIMEOUT' });
    expect(elapsed).toBeLessThan(2000);
    expect(imap.calls[0]?.timeoutMs).toBe(40);
    expect(imap.closed.close).toBe(1);
  });

  it('maps auth, refused-connection, TLS and missing-config failures to stable codes', async () => {
    const authFail = await makeEngine({
      imap: fakeImap({
        login: async () => {
          throw new MultiAccountSyncError('IMAP_COMMAND_FAILED', `IMAP LOGIN failed: NO bad password ${SECRET}`, 502);
        },
      }),
      smtp: fakeSmtp(async () => {
        throw new MultiAccountSyncError('SMTP_AUTH_FAILED', 'SMTP authentication failed: 535', 401);
      }),
    }).testAccountConnection({ credentials: IMAP_CREDS });
    expect(authFail).toEqual({
      imap: { ok: false, error: 'IMAP_AUTH_FAILED' },
      smtp: { ok: false, error: 'SMTP_AUTH_FAILED' },
    });

    const refused = await makeEngine({
      imap: fakeImap({
        connect: async () => {
          throw sysError('ECONNREFUSED');
        },
      }),
      smtp: fakeSmtp(async () => {
        throw new MultiAccountSyncError('SMTP_STARTTLS_FAILED', 'SMTP STARTTLS upgrade failed', 504);
      }),
    }).testAccountConnection({ credentials: IMAP_CREDS });
    expect(refused).toEqual({
      imap: { ok: false, error: 'IMAP_CONNECT_FAILED' },
      smtp: { ok: false, error: 'SMTP_TLS_FAILED' },
    });

    const missing = await makeEngine().testAccountConnection({
      credentials: { imapHost: 'imap.example.test', username: 'a@example.test', password: SECRET },
      provider: 'CUSTOM_IMAP',
    });
    expect(missing.imap.ok).toBe(true);
    expect(missing.smtp).toEqual({ ok: false, error: 'SMTP_NOT_CONFIGURED' });
  });

  it('never returns or logs the password', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const engine = makeEngine({
      imap: fakeImap({
        login: async () => {
          throw new MultiAccountSyncError('IMAP_COMMAND_FAILED', `LOGIN "${SECRET}" rejected`, 502);
        },
      }),
      smtp: fakeSmtp(async () => {
        throw new Error(`AUTH PLAIN ${SECRET}`);
      }),
    });

    const result = await engine.testAccountConnection({ credentials: IMAP_CREDS });

    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(result.smtp.error).toBe('SMTP_ERROR');
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(SECRET);
      }
    }
  });

  it('probes OAuth tokens for Gmail / Graph and reports OAUTH_NOT_CONFIGURED without a usable token', async () => {
    const seen: string[] = [];
    const fetchOk = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(`${String(url)} ${(init?.headers as Record<string, string>).authorization}`);
      return new Response('{"emailAddress":"a@gmail.com"}', { status: 200 });
    }) as typeof fetch;

    const gmail = await makeEngine({ fetchImpl: fetchOk }).testAccountConnection({
      credentials: { accessToken: 'tok-1' },
      provider: 'GMAIL_OAUTH',
    });
    expect(gmail).toEqual({ imap: { ok: true }, smtp: { ok: true } });
    expect(seen[0]).toBe('https://gmail.googleapis.com/gmail/v1/users/me/profile Bearer tok-1');

    const fetch401 = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
    const graph = await makeEngine({ fetchImpl: fetch401 }).testAccountConnection({
      credentials: { accessToken: 'tok-2', tenantId: 'contoso' },
    });
    expect(graph.imap).toEqual({ ok: false, error: 'OAUTH_TOKEN_INVALID' });

    const refreshOnly = await makeEngine({ fetchImpl: fetchOk }).testAccountConnection({
      credentials: { refreshToken: 'refresh-only' },
      provider: 'OUTLOOK_GRAPH',
    });
    expect(refreshOnly).toEqual({
      imap: { ok: false, error: 'OAUTH_NOT_CONFIGURED' },
      smtp: { ok: false, error: 'OAUTH_NOT_CONFIGURED' },
    });

    const expired = await makeEngine({ fetchImpl: fetchOk }).testAccountConnection({
      credentials: { accessToken: 'old', tokenExpiresAt: '2000-01-01T00:00:00Z' },
      provider: 'GMAIL_OAUTH',
    });
    expect(expired.imap.error).toBe('OAUTH_NOT_CONFIGURED');
    expect(seen).toHaveLength(1);

    const hung = await makeEngine({ fetchImpl: (() => never<Response>()) as typeof fetch }).testAccountConnection({
      credentials: { accessToken: 'tok-3' },
      provider: 'GMAIL_OAUTH',
      timeoutMs: 30,
    });
    expect(hung.imap).toEqual({ ok: false, error: 'OAUTH_TIMEOUT' });
  });
});

describe('resumeAccount', () => {
  function connectImap(engine: MultiAccountSyncEngine) {
    return engine.connectAccount({
      accountId: 'acc_imap',
      ownerId: 'owner-1',
      provider: 'CUSTOM_IMAP',
      email: 'alice@example.test',
      credentials: IMAP_CREDS,
    });
  }

  it.each(['SYNC_ERROR', 'DISCONNECTED'] as const)('restores %s to CONNECTED and runs one sync', async (status) => {
    const imap = fakeImap({ fetched: [{ uid: 11, flags: ['\\Seen'], raw: RAW_MESSAGE }] });
    const engine = makeEngine({ imap });
    connectImap(engine);
    if (status === 'DISCONNECTED') engine.disconnectAccount('acc_imap', 'owner-1');
    else engine.updateAccountStatus('acc_imap', 'owner-1', 'SYNC_ERROR', 'previous failure');

    const result = await engine.resumeAccount('owner-1', 'acc_imap', { timeoutMs: 5000 });

    expect(result.syncError).toBeUndefined();
    expect(result.account.status).toBe('CONNECTED');
    expect(result.sync?.syncedCount).toBe(1);
    expect(result.sync?.messages[0]?.parsed.subject).toBe('Hello again');
    expect(imap.calls).toHaveLength(1);
    expect(imap.calls[0]?.timeoutMs).toBe(5000);
  });

  it('returns syncError (not a throw) when the sync fails, leaving SYNC_ERROR', async () => {
    const engine = makeEngine({
      imap: fakeImap({
        connect: async () => {
          throw sysError('ECONNREFUSED');
        },
      }),
    });
    connectImap(engine);
    engine.disconnectAccount('acc_imap', 'owner-1');

    const result = await engine.resumeAccount('owner-1', 'acc_imap');

    expect(result.sync).toBeNull();
    expect(result.syncError).toContain('ECONNREFUSED');
    expect(result.account.status).toBe('SYNC_ERROR');
  });

  it('rejects unknown accounts and owner mismatches', async () => {
    const engine = makeEngine();
    connectImap(engine);
    await expect(engine.resumeAccount('owner-1', 'missing')).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
    await expect(engine.resumeAccount('intruder', 'acc_imap')).rejects.toMatchObject({ code: 'OWNER_MISMATCH' });
  });
});

describe('linked mailbox checkpoints', () => {
  const mime = (id: string) => RAW_MESSAGE.replace('m1@example.test', `${id}@example.test`);
  const json = (data: unknown) => Response.json(data);
  function linked(fetchImpl: typeof fetch, provider: 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH' = 'GMAIL_OAUTH') {
    const engine = makeEngine({ fetchImpl });
    const account = engine.connectAccount({
      ownerId: 'owner', provider, email: 'mail@example.test', credentials: { accessToken: 'fixture' },
      initialCursor: { historyId: '999', deltaToken: 'https://untrusted.test' },
    });
    return { engine, id: account.accountId };
  }

  it('keeps the pre-list Gmail baseline and drains both listing and history tails before committing', async () => {
    const requests: URL[] = [];
    const { engine, id } = linked(async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      const page = url.searchParams.get('pageToken');
      if (url.pathname.endsWith('/profile')) return json({ historyId: '100' });
      if (url.pathname.endsWith('/messages')) return json(page === 'list-tail'
        ? { messages: [{ id: 'c' }] } : { messages: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'list-tail' });
      if (url.pathname.endsWith('/history')) return json(page === 'history-tail'
        ? { history: [{ messages: [{ id: 'f' }] }], historyId: '106' }
        : { history: [{ messagesAdded: [{ message: { id: 'd' } }, { message: { id: 'e' } },
            { message: { id: 'other', labelIds: ['SENT'] } }] }], nextPageToken: 'history-tail', historyId: '105' });
      const key = url.pathname.split('/').pop()!;
      return json({ raw: Buffer.from(mime(key)).toString('base64url'), labelIds: ['INBOX', 'UNREAD'], historyId: '999' });
    });
    const seen: string[] = [];
    for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) {
      const result = await engine.syncAccountLive(id, 'owner', { maxMessages: 1, onMessage: async (message) => {
        await Promise.resolve();
        seen.push(message.providerMessageId);
        expect(engine.getAccount(id, 'owner')?.syncCursor.syncedMessageCount).toBe(seen.length - 1);
      } });
      expect(result.messages[0]?.unread).toBe(true);
      expect(result.hasMore).toBe(!['c', 'f'].includes(key));
      expect(engine.getAccount(id)?.syncCursor.historyId).toBe(key === 'f' ? '106' : '100');
    }
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(requests[0]?.pathname.endsWith('/profile')).toBe(true);
    expect(requests.filter((url) => url.pathname.endsWith('/profile'))).toHaveLength(1);
    const history = requests.filter((url) => url.pathname.endsWith('/history'));
    expect(history).toHaveLength(2);
    expect(history.every((url) => url.searchParams.get('startHistoryId') === '100' && url.searchParams.get('labelId') === 'INBOX')).toBe(true);
    expect(history[1]?.searchParams.get('pageToken')).toBe('history-tail');
    await engine.syncAccountLive(id, 'owner', { mailbox: 'Label_1', maxMessages: 1 });
    expect(requests.at(-2)?.searchParams.get('labelIds')).toBe('Label_1');
    // Syncing another folder must not wipe the INBOX checkpoint.
    expect(engine.getAccount(id)?.syncCursor.folderCursors?.INBOX?.historyId).toBe('106');
  });

  it('never moves the cursor past a failed fetch or an unacknowledged message; retries the old history', async () => {
    let failure = false;
    const starts: string[] = [];
    const { engine, id } = linked(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '10' });
      if (url.pathname.endsWith('/messages')) return json({ messages: [] });
      if (url.pathname.endsWith('/history')) {
        starts.push(url.searchParams.get('startHistoryId')!);
        return json({ history: [{ messages: [{ id: 'retry' }] }], historyId: '11' });
      }
      if (failure) return new Response(SECRET, { status: 503 });
      return json({ raw: Buffer.from(mime('retry')).toString('base64url'), labelIds: ['INBOX'] });
    });
    await engine.syncAccountLive(id, 'owner');
    const prior = engine.getAccount(id)!.syncCursor;
    failure = true;
    await expect(engine.syncAccountLive(id, 'owner')).rejects.toMatchObject({ code: 'GMAIL_MESSAGE_FETCH_FAILED' });
    failure = false;
    await expect(engine.syncAccountLive(id, 'owner', { onMessage: async () => { throw new Error(SECRET); } }))
      .rejects.toMatchObject({ code: 'SYNC_FAILED' });
    expect(engine.getAccount(id)).toMatchObject({ status: 'SYNC_ERROR', syncCursor: {
      lastError: 'SYNC_FAILED', historyId: '10', lastSyncedAt: prior.lastSyncedAt, syncedMessageCount: 0,
    } });
    await engine.syncAccountLive(id, 'owner');
    expect(starts).toEqual(['10', '10', '10']);
    expect(engine.getAccount(id)?.syncCursor.historyId).toBe('11');
  });

  it('continues Graph at the page cap, message cap and mid-final page; ignores tombstones', async () => {
    const graph = 'https://graph.microsoft.com/v1.0/me';
    const visited: number[] = [];
    const { engine, id } = linked(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/$value')) return new Response(mime(url.pathname.split('/').at(-2)!));
      const page = Number(url.searchParams.get('page') ?? '1');
      visited.push(page);
      if (page === 22) return json({ value: [{ id: 'b', isRead: true }, { id: 'c', isRead: false }], '@odata.deltaLink': `${graph}?page=23` });
      return json({ value: page < 21 ? [{ id: 'removed', '@removed': {} }] : [{ id: 'a', isRead: false }],
        '@odata.nextLink': `${graph}?page=${page + 1}` });
    }, 'OUTLOOK_GRAPH');
    const sync = () => engine.syncAccountLive(id, 'owner', { maxMessages: 1 });
    expect(await sync()).toMatchObject({ syncedCount: 0, hasMore: true });
    expect(visited).toHaveLength(20);
    expect(await sync()).toMatchObject({ messages: [{ providerMessageId: 'a', unread: true }], hasMore: true });
    expect(await sync()).toMatchObject({ messages: [{ providerMessageId: 'b', unread: false }], hasMore: true });
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBeUndefined();
    expect(await sync()).toMatchObject({ messages: [{ providerMessageId: 'c', unread: true }], hasMore: false });
    expect(visited).toHaveLength(22);
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBe(`${graph}?page=23`);
    expect(JSON.stringify(engine.listAccounts('owner'))).not.toContain('graph.microsoft.com');
  });

  it.each(['http://graph.microsoft.com/x', 'https://graph.microsoft.com.example.test/', 'https://graph.microsoft.com:8443/',
    'https://user@graph.microsoft.com/', 'blob:https://graph.microsoft.com/id', '/relative', 'https://other.test/'])('rejects untrusted Graph continuation %s', async (link) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json({ value: [], '@odata.nextLink': link }));
    const { engine, id } = linked(fetchImpl, 'OUTLOOK_GRAPH');
    await expect(engine.syncAccountLive(id, 'owner')).rejects.toMatchObject({ code: 'PROVIDER_INVALID_RESPONSE' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBeUndefined();
  });

  it('refuses provider redirects and never advances Graph past failed MIME fetches', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.redirect('https://other.test', 302))
      .mockResolvedValueOnce(json({ value: [{ id: 'failed' }], '@odata.deltaLink': 'https://graph.microsoft.com/next' }))
      .mockResolvedValueOnce(new Response(SECRET, { status: 503 }));
    const { engine, id } = linked(fetchImpl, 'OUTLOOK_GRAPH');
    await expect(engine.syncAccountLive(id, 'owner')).rejects.toMatchObject({ code: 'PROVIDER_REDIRECT' });
    await expect(engine.syncAccountLive(id, 'owner')).rejects.toMatchObject({ code: 'GRAPH_MESSAGE_FETCH_FAILED' });
    expect(fetchImpl.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBeUndefined();
  });

  it.each(['disconnect', 'replace'] as const)('discards an old refresh response after %s', async (change) => {
    let resolve!: (res: Response) => void;
    const deferred = new Promise<Response>((done) => { resolve = done; });
    const fetchImpl = vi.fn<typeof fetch>(() => deferred);
    const engine = makeEngine({ fetchImpl });
    const { accountId } = engine.connectAccount({ provider: 'GMAIL_OAUTH', email: 'mail@example.test', ownerId: 'owner',
      credentials: { refreshToken: 'fixture', clientId: 'fixture' } });
    const flight = engine.syncAccountLive(accountId, 'owner');
    const current = change === 'disconnect' ? engine.disconnectAccount(accountId, 'owner')
      : engine.rotateAccountCredentials(accountId, 'owner', { accessToken: 'replacement' });
    resolve(json({ access_token: 'superseded' }));
    await expect(flight).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(engine.getAccount(accountId)).toEqual(current);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not replace a previous Gmail checkpoint with a malformed success page', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ historyId: '12' }))
      .mockResolvedValueOnce(json({ messages: [] }))
      .mockResolvedValueOnce(json({ historyId: '13', history: null }));
    const { engine, id } = linked(fetchImpl);
    await engine.syncAccountLive(id, 'owner');
    await expect(engine.syncAccountLive(id, 'owner')).rejects.toMatchObject({ code: 'PROVIDER_INVALID_RESPONSE' });
    expect(engine.getAccount(id)?.syncCursor.historyId).toBe('12');
  });

  it('keeps private cursors out of account lists and rejects relinking under a different identity', () => {
    const engine = makeEngine();
    const input = { ownerId: 'owner', provider: 'GMAIL_OAUTH' as const, email: 'Mail@Example.Test', credentials: { accessToken: 'fixture' } };
    const account = engine.linkAccount(input, []);
    const updated = engine.updateSyncCursor(account.accountId, 'owner', { historyId: '123', lastError: SECRET });
    expect(isOAuthMailbox('CUSTOM_IMAP')).toBe(false);
    expect(isOAuthMailbox(account.provider)).toBe(true);
    expect(publicMailAccount(updated).syncCursor).not.toHaveProperty('historyId');
    expect(publicMailAccount(updated).syncCursor.lastError).toBe('SYNC_FAILED');
    expect(() => engine.linkAccount({ ...input, provider: 'OUTLOOK_GRAPH' }, [])).toThrow();
    expect(() => engine.linkAccount({ ...input, ownerId: 'other', accountId: account.accountId }, [])).toThrow();
    expect(() => engine.linkAccount({ ...input, email: 'mine@local.test' }, ['local.test'])).toThrow();
    expect(engine.linkAccount({ ...input, email: 'mail@example.test' }, []).accountId).toBe(account.accountId);
  });
});

describe('resolveAccountSender', () => {
  it('returns null for QUANT_MOX, unknown accounts and owner mismatches', () => {
    const engine = makeEngine();
    engine.connectAccount({
      accountId: 'acc_mox',
      ownerId: 'owner-1',
      provider: 'QUANT_MOX',
      email: 'me@quantmail.in',
      credentials: { moxBaseUrl: 'https://mox.invalid', moxApiKey: 'k' },
    });
    engine.connectAccount({
      accountId: 'acc_imap',
      ownerId: 'owner-1',
      provider: 'CUSTOM_IMAP',
      email: 'alice@example.test',
      credentials: IMAP_CREDS,
    });

    expect(engine.resolveAccountSender('acc_mox', 'owner-1')).toBeNull();
    expect(engine.resolveAccountSender('nope', 'owner-1')).toBeNull();
    expect(engine.resolveAccountSender('acc_imap', 'someone-else')).toBeNull();
  });

  it('sends through the account SMTP transport with a MoxClientPort-compatible result', async () => {
    const smtp = fakeSmtp();
    const engine = makeEngine({ smtp });
    engine.connectAccount({
      accountId: 'acc_imap',
      ownerId: 'owner-1',
      provider: 'CUSTOM_IMAP',
      email: 'alice@example.test',
      credentials: IMAP_CREDS,
    });

    const sender = engine.resolveAccountSender('acc_imap', 'owner-1');
    expect(sender?.provider).toBe('CUSTOM_IMAP');

    const result = await sender!.sendMessage({
      from: 'alice@example.test',
      to: ['bob@example.test'],
      subject: 'Re: Hello',
      text: 'plain',
      html: '<p>plain</p>',
      inReplyTo: '<m1@example.test>',
      references: ['<m1@example.test>'],
      headers: { 'X-Quant-Approval-Grant': 'grant-1' },
    });

    expect(smtp.calls[0]).toMatchObject({ host: 'smtp.example.test', username: 'alice@example.test' });
    expect(smtp.sent[0]).toMatchObject({
      to: ['bob@example.test'],
      text: 'plain',
      html: '<p>plain</p>',
      inReplyTo: '<m1@example.test>',
      headers: { 'X-Quant-Approval-Grant': 'grant-1' },
    });
    expect(result.status).toBe('ACCEPTED');
    expect(result.accountProvider).toBe('CUSTOM_IMAP');
    expect(result.messageId).toBe(smtp.sent[0]?.messageId);
    expect(result.accepted).toEqual(['bob@example.test']);
    await expect(sender!.healthCheck()).resolves.toMatchObject({ reachable: true });
  });

  it('sends Gmail accounts through Gmail REST messages.send with the stored token', async () => {
    const requests: Array<{ url: string; auth?: string }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), auth: (init?.headers as Record<string, string>).authorization });
      return new Response('{"id":"gm-1"}', { status: 200 });
    }) as typeof fetch;
    const engine = makeEngine({ fetchImpl });
    engine.connectAccount({
      accountId: 'acc_gmail',
      ownerId: 'owner-1',
      provider: 'GMAIL_OAUTH',
      email: 'alice@gmail.com',
      credentials: { accessToken: 'gmail-token' },
    });

    const result = await engine.resolveAccountSender('acc_gmail', 'owner-1')!.sendMessage({
      from: 'alice@gmail.com',
      to: ['bob@example.test'],
      subject: 'Hi',
      text: 'hello',
    });

    expect(requests[0]).toEqual({
      url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
      auth: 'Bearer gmail-token',
    });
    expect(result.submitId).toBe('gm-1');
    expect(result.accountProvider).toBe('GMAIL_OAUTH');
  });
});
