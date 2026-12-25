import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuantyWorkspaceTools, type QuantyThreadState, type QuantyWorkspaceAdapter } from '../src/quanty-workspace.js';
import {
  createAiMailAssistant,
  extractOtpLocally,
  handleAiMailRequest,
  type AiMailRequestContext,
  type CreateAiMailAssistantOptions,
  type QuantyChatWorkspaceContext,
  type ThreadSummarizeInput,
} from '../src/ai-mail-assistant.js';

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

type StubHandler = (req: CapturedRequest, res: ServerResponse) => void;

let stubServer: Server;
let stubPort = 0;
let captured: CapturedRequest[] = [];

function sendChat(
  res: ServerResponse,
  content: string,
  status = 200,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(
    JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    }),
  );
}

function sendUpstreamError(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const defaultHandler: StubHandler = (_req, res) => {
  sendChat(res, JSON.stringify({ summaryBullets: ['ok'], actionItems: [], detectedEvents: [] }));
};

let handler: StubHandler = defaultHandler;

const ENV_KEYS = [
  'QUANTMAIL_AI_BASE_URL',
  'QUANTMAIL_AI_API_KEY',
  'BIFROST_VIRTUAL_KEY',
  'QUANTY_ROUTER_API_KEY',
  'QUANTCODE_ROUTER_API_KEY',
] as const;
const savedEnv: Record<string, string | undefined> = {};

function clearAiEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

function stubBase(): string {
  return `http://127.0.0.1:${stubPort}/v1`;
}

function makeAssistant(overrides: Partial<CreateAiMailAssistantOptions> = {}) {
  return createAiMailAssistant({ baseUrl: stubBase(), apiKey: 'test-virtual-key', ...overrides });
}

function firstMessageContent(req: CapturedRequest, index = 0): string {
  const messages = req.body['messages'];
  if (!Array.isArray(messages)) return '';
  const entry = messages[index] as { content?: unknown } | undefined;
  return typeof entry?.content === 'string' ? entry.content : '';
}

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  stubServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          body = {};
        }
      }
      const record: CapturedRequest = { method: req.method, url: req.url, headers: req.headers, body };
      captured.push(record);
      handler(record, res);
    });
  });
  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
  const address = stubServer.address();
  if (!address || typeof address === 'string') throw new Error('stub server failed to bind');
  stubPort = address.port;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => stubServer.close((error) => (error ? reject(error) : resolve())));
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  clearAiEnv();
  captured = [];
  handler = defaultHandler;
});

afterEach(() => {
  clearAiEnv();
});

/* -------------------------------------------------------------------------- */
/* Assistant: Bifrost calls                                                   */
/* -------------------------------------------------------------------------- */

describe('createAiMailAssistant', () => {
  it('summarizes a thread with quant-mantle, sending both Bifrost auth headers', async () => {
    handler = (_req, res) => {
      sendChat(
        res,
        [
          'Here is the structured summary you asked for:',
          '```json',
          JSON.stringify({
            summaryBullets: ['Priya shared the Q4 launch plan.', 'The budget review is still pending.'],
            actionItems: ['Send the revised budget by Friday'],
            detectedEvents: [
              { title: 'Q4 launch review', dateHint: 'Tue, 23 Dec 2026 at 3:00 PM', startDate: '2026-12-23T15:00:00Z' },
            ],
          }),
          '```',
        ].join('\n'),
      );
    };
    const assistant = makeAssistant();
    const result = await assistant.summarizeThread({
      subject: 'Q4 launch plan',
      participants: ['priya@example.com', 'me@quantmail.in'],
      messages: [
        {
          from: 'priya@example.com',
          to: ['me@quantmail.in'],
          date: '2026-12-18T09:00:00Z',
          subject: 'Q4 launch plan',
          body: 'Your old verification code was 482913. Let us meet Tuesday.',
        },
        {
          from: 'priya@example.com',
          to: ['me@quantmail.in'],
          date: '2026-12-19T09:30:00Z',
          subject: 'Re: Q4 launch plan',
          body: 'New login code: 771204. Please review the budget before Friday.',
        },
      ],
    });

    expect(captured).toHaveLength(1);
    const request = captured[0]!;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/v1/chat/completions');
    expect(request.headers['authorization']).toBe('Bearer test-virtual-key');
    expect(request.headers['x-bf-vk']).toBe('test-virtual-key');
    expect(request.body['model']).toBe('quant-mantle');
    expect(typeof request.body['temperature']).toBe('number');
    expect(typeof request.body['max_tokens']).toBe('number');
    expect(Array.isArray(request.body['messages'])).toBe(true);
    expect(firstMessageContent(request, 1)).toContain('Please review the budget before Friday.');

    expect(result).toEqual({
      ok: true,
      summaryBullets: ['Priya shared the Q4 launch plan.', 'The budget review is still pending.'],
      actionItems: ['Send the revised budget by Friday'],
      detectedOtp: '771204',
      detectedEvents: [
        { title: 'Q4 launch review', dateHint: 'Tue, 23 Dec 2026 at 3:00 PM', startDate: '2026-12-23T15:00:00Z' },
      ],
    });
  });

  it('assists drafting with quant-mantle and returns validated subject/body', async () => {
    handler = (_req, res) => {
      sendChat(
        res,
        '```json\n' +
          JSON.stringify({
            subject: 'Q4 launch plan — revised timeline',
            body: 'Dear Priya,\n\nPlease find the revised launch timeline attached.\n\nBest regards,',
          }) +
          '\n```',
      );
    };
    const assistant = makeAssistant();
    const result = await assistant.assistDraft({
      mode: 'formal',
      subject: 'Q4 launch plan',
      currentBody: 'hey priya here is the plan',
      customPrompt: 'Keep it short and mention the attachment.',
    });

    expect(captured).toHaveLength(1);
    const request = captured[0]!;
    expect(request.headers['authorization']).toBe('Bearer test-virtual-key');
    expect(request.headers['x-bf-vk']).toBe('test-virtual-key');
    expect(request.body['model']).toBe('quant-mantle');
    expect(firstMessageContent(request, 0)).toContain('Keep it short and mention the attachment.');
    expect(result).toEqual({
      ok: true,
      subject: 'Q4 launch plan — revised timeline',
      body: 'Dear Priya,\n\nPlease find the revised launch timeline attached.\n\nBest regards,',
    });
  });

  it('builds a safe smart-search query, resolving relative dates and stripping invalid fields', async () => {
    handler = (_req, res) => {
      sendChat(
        res,
        JSON.stringify({
          query: 'invoice',
          hasFiles: 'yes',
          from: 'alice@example.com',
          afterDate: '2026-12-12',
          beforeDate: '2026-02-30',
          to: 'bob@example.com',
          extraField: 'must be dropped',
        }),
      );
    };
    const assistant = makeAssistant();
    const now = new Date('2026-12-19T10:00:00Z');
    const result = await assistant.buildSmartSearchQuery('invoices from alice from last week', { now });

    expect(captured).toHaveLength(1);
    const request = captured[0]!;
    expect(request.body['model']).toBe('quant-mantle');
    const systemPrompt = firstMessageContent(request, 0);
    expect(systemPrompt).toContain('2026-12-19T10:00:00.000Z');
    expect(systemPrompt).toContain('Saturday');

    expect(result).toEqual({
      ok: true,
      query: 'invoice',
      from: 'alice@example.com',
      afterDate: '2026-12-12',
    });
    expect(result).not.toHaveProperty('hasFiles');
    expect(result).not.toHaveProperty('beforeDate');
    expect(result).not.toHaveProperty('to');
    expect(result).not.toHaveProperty('extraField');
  });

  it('keeps valid smart-search filters and drops an invalid from value', async () => {
    handler = (_req, res) => {
      sendChat(
        res,
        JSON.stringify({
          query: '  contract   renewal  ',
          hasFiles: true,
          from: 'not a sender value',
          afterDate: '2026-12-01',
          beforeDate: '2026-12-31',
        }),
      );
    };
    const result = await makeAssistant().buildSmartSearchQuery('contract renewals with files this month');
    expect(result).toEqual({
      ok: true,
      query: 'contract renewal',
      hasFiles: true,
      afterDate: '2026-12-01',
      beforeDate: '2026-12-31',
    });
  });

  it('maps HTTP 429 with Retry-After to AI_QUOTA_EXCEEDED and still returns the local OTP', async () => {
    handler = (_req, res) => {
      sendUpstreamError(res, 429, { error: { message: 'upstream quota detail' } }, { 'retry-after': '3600' });
    };
    const result = await makeAssistant().summarizeThread({
      subject: 'Your login code',
      messages: [{ from: 'security@example.com', body: 'Your one-time password is 445566. It expires in 10 minutes.' }],
    });
    expect(result).toEqual({
      ok: false,
      code: 'AI_QUOTA_EXCEEDED',
      message: 'Quanty AI daily limit reached. Try again after the quota resets.',
      retryAfter: 3600,
      detectedOtp: '445566',
    });
    expect(result).not.toHaveProperty('summaryBullets');
    expect(result).not.toHaveProperty('actionItems');
    expect(JSON.stringify(result)).not.toContain('upstream quota detail');
  });

  it('reads retry_after from the 429 body when the Retry-After header is absent', async () => {
    handler = (_req, res) => {
      sendUpstreamError(res, 429, { retry_after: 120 });
    };
    const assistant = makeAssistant();
    const draft = await assistant.assistDraft({ mode: 'concise', subject: 'Hi', currentBody: 'Hello there, I hope this is fine.' });
    expect(draft).toEqual({
      ok: false,
      code: 'AI_QUOTA_EXCEEDED',
      message: 'Quanty AI daily limit reached. Try again after the quota resets.',
      retryAfter: 120,
    });
    const search = await assistant.buildSmartSearchQuery('unread mail');
    expect(search).toMatchObject({ ok: false, code: 'AI_QUOTA_EXCEEDED', retryAfter: 120 });

    handler = (_req, res) => {
      sendUpstreamError(res, 429, { error: { reset: 90 } });
    };
    const resetSearch = await assistant.buildSmartSearchQuery('unread mail again');
    expect(resetSearch).toMatchObject({ ok: false, code: 'AI_QUOTA_EXCEEDED', retryAfter: 90 });
  });

  it('maps 503 to AI_UNAVAILABLE without fabricating a summary, keeping the local OTP', async () => {
    handler = (_req, res) => {
      sendUpstreamError(res, 503, { error: 'internal upstream secret failure' });
    };
    const result = await makeAssistant().summarizeThread({
      subject: 'OTP',
      messages: [{ from: 'bank@example.com', body: 'Your OTP is 556677.' }],
    });
    expect(result).toEqual({
      ok: false,
      code: 'AI_UNAVAILABLE',
      message: 'Quanty AI is temporarily unavailable.',
      retryAfter: null,
      detectedOtp: '556677',
    });
    expect('summaryBullets' in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain('internal upstream secret');
  });

  it('maps malformed or empty upstream content and auth errors to AI_UNAVAILABLE', async () => {
    const assistant = makeAssistant();
    const thread: ThreadSummarizeInput = {
      subject: 'Summary please',
      messages: [{ from: 'a@example.com', body: 'Plain message without a code.' }],
    };

    handler = (_req, res) => sendChat(res, '');
    expect(await assistant.summarizeThread(thread)).toMatchObject({
      ok: false,
      code: 'AI_UNAVAILABLE',
      message: 'Quanty AI is temporarily unavailable.',
      retryAfter: null,
      detectedOtp: null,
    });

    handler = (_req, res) => sendChat(res, '{"summaryBullets": "not-an-array", "actionItems": []}');
    expect(await assistant.summarizeThread(thread)).toMatchObject({ ok: false, code: 'AI_UNAVAILABLE' });

    handler = (_req, res) => sendUpstreamError(res, 401, { error: 'invalid api key test-virtual-key' });
    const unauthorized = await assistant.summarizeThread(thread);
    expect(unauthorized).toMatchObject({
      ok: false,
      code: 'AI_UNAVAILABLE',
      message: 'Quanty AI is temporarily unavailable.',
      retryAfter: null,
    });
    expect(JSON.stringify(unauthorized)).not.toContain('test-virtual-key');

    handler = (_req, res) => sendUpstreamError(res, 500, { error: 'boom' });
    expect(await assistant.buildSmartSearchQuery('anything')).toMatchObject({ ok: false, code: 'AI_UNAVAILABLE' });
  });

  it('returns AI_UNAVAILABLE without any network call when no API key is configured', async () => {
    let fetchCalls = 0;
    const assistant = createAiMailAssistant({
      baseUrl: stubBase(),
      apiKey: null,
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('network must not be used without a key');
      }) as typeof fetch,
    });
    const result = await assistant.summarizeThread({
      subject: 'OTP',
      messages: [{ from: 'bank@example.com', body: 'Verification code: 482913' }],
    });
    expect(fetchCalls).toBe(0);
    expect(captured).toHaveLength(0);
    expect(result).toEqual({
      ok: false,
      code: 'AI_UNAVAILABLE',
      message: 'Quanty AI is not configured on this server.',
      retryAfter: null,
      detectedOtp: '482913',
    });
  });

  it('reads base URL and API key from env at call time and accepts a full endpoint override', async () => {
    process.env['QUANTMAIL_AI_BASE_URL'] = stubBase();
    process.env['BIFROST_VIRTUAL_KEY'] = 'env-key-one';
    const assistant = createAiMailAssistant();
    handler = (_req, res) =>
      sendChat(res, JSON.stringify({ query: 'hello', hasFiles: false }));

    const first = await assistant.buildSmartSearchQuery('hello');
    expect(first).toEqual({ ok: true, query: 'hello', hasFiles: false });
    expect(captured[0]!.headers['authorization']).toBe('Bearer env-key-one');
    expect(captured[0]!.headers['x-bf-vk']).toBe('env-key-one');

    process.env['BIFROST_VIRTUAL_KEY'] = 'env-key-two';
    const second = await assistant.buildSmartSearchQuery('hello again');
    expect(second.ok).toBe(true);
    expect(captured[1]!.headers['authorization']).toBe('Bearer env-key-two');
    expect(captured[1]!.headers['x-bf-vk']).toBe('env-key-two');

    const fullEndpointAssistant = makeAssistant({ baseUrl: `${stubBase()}/chat/completions` });
    await fullEndpointAssistant.buildSmartSearchQuery('endpoint override');
    expect(captured[2]!.url).toBe('/v1/chat/completions');
  });
});

/* -------------------------------------------------------------------------- */
/* Local OTP extraction                                                       */
/* -------------------------------------------------------------------------- */

describe('extractOtpLocally', () => {
  it.each([
    ['Your OTP is 482913.', '482913'],
    ['Verification code: 1234', '1234'],
    ['Your security code is 123-456 for this login.', '123456'],
    ['Passcode: 99887766', '99887766'],
    ['482913 is your login code', '482913'],
    ['Use 556677 as your one-time password.', '556677'],
    ['Sign-in code: 4321. It expires in 10 minutes.', '4321'],
    ['<p>Your <b>OTP</b> is <strong>778899</strong></p>', '778899'],
    ['<div>Your verification code is 246810</div>', '246810'],
    ['482913', '482913'],
    ['Your OTP was sent. Order total 1,234,567.', null],
    ['Meeting confirmed for 2026-12-19 at 10:30.', null],
    ['Call us on +91 9876543210 for help.', null],
    ['Total amount ₹123456 payable.', null],
    ['Invoice 987654 due next week', null],
    ['Your OTP is 2026.', null],
    ['No code words here, just a 4 digit year 1999.', null],
  ])('extracts from %j -> %j', (text, expected) => {
    expect(extractOtpLocally(text)).toBe(expected);
  });
});

/* -------------------------------------------------------------------------- */
/* HTTP route handler                                                         */
/* -------------------------------------------------------------------------- */

let routeServer: Server;
let routeBase = '';
let routeCtx: AiMailRequestContext = { ownerId: null, loadThread: () => null };

async function aiCall(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    contentType?: string | null;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init.contentType !== null) headers['content-type'] = init.contentType ?? 'application/json';
  return fetch(`${routeBase}${path}`, {
    method: init.method ?? 'POST',
    headers,
    body: init.rawBody !== undefined ? init.rawBody : init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

beforeAll(async () => {
  routeServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void handleAiMailRequest(req, res, url.pathname, routeCtx)
      .then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
        }
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Request failed' } }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
  });
  await new Promise<void>((resolve) => routeServer.listen(0, '127.0.0.1', () => resolve()));
  const address = routeServer.address();
  if (!address || typeof address === 'string') throw new Error('route server failed to bind');
  routeBase = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => routeServer.close((error) => (error ? reject(error) : resolve())));
});

const SAMPLE_THREAD: ThreadSummarizeInput = {
  subject: 'Quarterly invoice',
  participants: ['billing@example.com', 'me@quantmail.in'],
  messages: [
    {
      from: 'billing@example.com',
      date: '2026-12-19T08:00:00Z',
      subject: 'Quarterly invoice',
      body: 'Hi, your verification code is 246810. The invoice is due on 23 Dec 2026 at 3 PM.',
    },
  ],
};

beforeEach(() => {
  routeCtx = {
    ownerId: null,
    loadThread: () => null,
    assistant: makeAssistant(),
  };
});

describe('handleAiMailRequest', () => {
  it('returns 401 JSON without an authenticated owner and makes no AI call', async () => {
    routeCtx = { ownerId: null, loadThread: () => SAMPLE_THREAD, assistant: makeAssistant() };
    const res = await aiCall('/v1/ai/summarize-thread', { body: { threadId: 'thr_1' } });
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Sign in required' } });
    expect(captured).toHaveLength(0);
  });

  it('returns 404 for threads owned by another tenant or unknown threads (cross-tenant isolation)', async () => {
    const store = new Map<string, ThreadSummarizeInput>([['owner-a:thr_1', SAMPLE_THREAD]]);
    const lookups: Array<{ ownerId: string; threadId: string }> = [];
    routeCtx = {
      ownerId: 'owner-b',
      loadThread: (ownerId, threadId) => {
        lookups.push({ ownerId, threadId });
        return store.get(`${ownerId}:${threadId}`) ?? null;
      },
      assistant: makeAssistant(),
    };

    const foreign = await aiCall('/v1/ai/summarize-thread', { body: { threadId: 'thr_1' } });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: { code: 'THREAD_NOT_FOUND', message: 'Thread not found' } });

    routeCtx.ownerId = 'owner-a';
    const missing = await aiCall('/v1/ai/summarize-thread', { body: { threadId: 'thr_missing' } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: 'THREAD_NOT_FOUND', message: 'Thread not found' } });
    expect(lookups).toEqual([
      { ownerId: 'owner-b', threadId: 'thr_1' },
      { ownerId: 'owner-a', threadId: 'thr_missing' },
    ]);
    expect(captured).toHaveLength(0);
  });

  it('returns 200 with the Quanty summary and ignores client-supplied thread content', async () => {
    handler = (_req, res) => {
      sendChat(
        res,
        JSON.stringify({
          summaryBullets: ['Billing sent the quarterly invoice.', 'Payment is due on 23 Dec 2026.'],
          actionItems: ['Pay the invoice by 23 Dec 2026'],
          detectedEvents: [{ title: 'Invoice due', dateHint: 'Wed, 23 Dec 2026 at 3:00 PM', startDate: '2026-12-23' }],
        }),
      );
    };
    routeCtx = {
      ownerId: 'owner-a',
      loadThread: (ownerId, threadId) => (ownerId === 'owner-a' && threadId === 'thr_1' ? SAMPLE_THREAD : null),
      assistant: makeAssistant(),
    };

    const res = await aiCall('/v1/ai/summarize-thread', {
      body: {
        threadId: 'thr_1',
        subject: 'INJECTED SUBJECT',
        messages: [{ body: 'INJECTED MESSAGE BODY' }],
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toEqual({
      ok: true,
      summaryBullets: ['Billing sent the quarterly invoice.', 'Payment is due on 23 Dec 2026.'],
      actionItems: ['Pay the invoice by 23 Dec 2026'],
      detectedOtp: '246810',
      detectedEvents: [{ title: 'Invoice due', dateHint: 'Wed, 23 Dec 2026 at 3:00 PM', startDate: '2026-12-23' }],
    });
    const prompt = firstMessageContent(captured[0]!, 1);
    expect(prompt).toContain('Quarterly invoice');
    expect(prompt).toContain('The invoice is due on 23 Dec 2026 at 3 PM.');
    expect(prompt).not.toContain('INJECTED');
  });

  it('returns 429 with a Retry-After header for quota errors while keeping the local OTP', async () => {
    handler = (_req, res) => {
      sendUpstreamError(res, 429, { retry_after: 1800 }, { 'retry-after': '1800' });
    };
    routeCtx = {
      ownerId: 'owner-a',
      loadThread: () => SAMPLE_THREAD,
      assistant: makeAssistant(),
    };
    const res = await aiCall('/v1/ai/summarize-thread', { body: { threadId: 'thr_1' } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('1800');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: false,
      code: 'AI_QUOTA_EXCEEDED',
      message: 'Quanty AI daily limit reached. Try again after the quota resets.',
      retryAfter: 1800,
      detectedOtp: '246810',
    });
    expect(body).not.toHaveProperty('summaryBullets');
  });

  it('returns 400 for malformed JSON and invalid bodies', async () => {
    routeCtx = {
      ownerId: 'owner-a',
      loadThread: () => SAMPLE_THREAD,
      assistant: makeAssistant(),
    };
    const malformed = await aiCall('/v1/ai/summarize-thread', { rawBody: '{"threadId":' });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON' },
    });

    const arrayBody = await aiCall('/v1/ai/summarize-thread', { body: ['thr_1'] });
    expect(arrayBody.status).toBe(400);
    expect(await arrayBody.json()).toMatchObject({ error: { code: 'INVALID_BODY' } });

    const missingThread = await aiCall('/v1/ai/summarize-thread', { body: {} });
    expect(missingThread.status).toBe(400);
    expect(await missingThread.json()).toMatchObject({ error: { code: 'INVALID_THREAD_ID' } });
    expect(captured).toHaveLength(0);
  });

  it('rejects non-POST with 405 and non-JSON content types with 415', async () => {
    routeCtx = { ownerId: 'owner-a', loadThread: () => SAMPLE_THREAD, assistant: makeAssistant() };
    const getRes = await aiCall('/v1/ai/summarize-thread', { method: 'GET', contentType: null });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');
    expect(await getRes.json()).toMatchObject({ error: { code: 'METHOD_NOT_ALLOWED' } });

    const textRes = await aiCall('/v1/ai/summarize-thread', {
      body: { threadId: 'thr_1' },
      contentType: 'text/plain',
    });
    expect(textRes.status).toBe(415);
    expect(await textRes.json()).toMatchObject({ error: { code: 'UNSUPPORTED_MEDIA_TYPE' } });

    const unknown = await aiCall('/v1/ai/not-a-route', { body: {} });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('serves draft-assist with validation and smart-search with safe structured output', async () => {
    routeCtx = { ownerId: 'owner-a', loadThread: () => null, assistant: makeAssistant() };

    const invalidMode = await aiCall('/v1/ai/draft-assist', {
      body: { mode: 'pirate', subject: 'Hi', currentBody: 'Hello' },
    });
    expect(invalidMode.status).toBe(400);
    expect(await invalidMode.json()).toMatchObject({ error: { code: 'INVALID_MODE' } });

    const longPrompt = await aiCall('/v1/ai/draft-assist', {
      body: { mode: 'formal', subject: 'Hi', currentBody: 'Hello', customPrompt: 'x'.repeat(1001) },
    });
    expect(longPrompt.status).toBe(400);
    expect(await longPrompt.json()).toMatchObject({ error: { code: 'INVALID_CUSTOM_PROMPT' } });

    const emptyBody = await aiCall('/v1/ai/draft-assist', {
      body: { mode: 'concise', subject: 'Hi', currentBody: '   ' },
    });
    expect(emptyBody.status).toBe(400);
    expect(await emptyBody.json()).toMatchObject({ error: { code: 'EMPTY_BODY' } });

    handler = (_req, res) =>
      sendChat(res, JSON.stringify({ subject: 'Quick update', body: 'Hi Priya, the plan is attached. Thanks!' }));
    const draft = await aiCall('/v1/ai/draft-assist', {
      body: { mode: 'concise', subject: 'Update', currentBody: 'Hello Priya, I wanted to share the plan attached.' },
    });
    expect(draft.status).toBe(200);
    expect(await draft.json()).toEqual({
      ok: true,
      subject: 'Quick update',
      body: 'Hi Priya, the plan is attached. Thanks!',
    });

    handler = (_req, res) =>
      sendChat(res, JSON.stringify({ query: 'invoice', hasFiles: true, afterDate: '2026-12-12', beforeDate: 'bad' }));
    const search = await aiCall('/v1/ai/smart-search', { body: { query: 'invoices with files since last week' } });
    expect(search.status).toBe(200);
    expect(await search.json()).toEqual({ ok: true, query: 'invoice', hasFiles: true, afterDate: '2026-12-12' });

    const badQuery = await aiCall('/v1/ai/smart-search', { body: { query: '' } });
    expect(badQuery.status).toBe(400);
    expect(await badQuery.json()).toMatchObject({ error: { code: 'INVALID_QUERY' } });

    handler = (_req, res) => sendUpstreamError(res, 503, { error: 'down' });
    const unavailable = await aiCall('/v1/ai/draft-assist', {
      body: { mode: 'friendly', subject: 'Hi', currentBody: 'Hello there' },
    });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({
      ok: false,
      code: 'AI_UNAVAILABLE',
      message: 'Quanty AI is temporarily unavailable.',
      retryAfter: null,
    });
  });

  it('handles POST /v1/ai/chat with grounded sources, strips hallucinated IDs, and fails closed', async () => {
    routeCtx = {
      ownerId: 'owner_chat_1',
      loadThread: () => null,
      loadWorkspaceContext: () => ({
        module: 'mail',
        activeThread: {
          threadId: 'th_real_1',
          subject: 'Security OTP',
          messages: [{ from: 'id@quantmail.in', body: 'Your verification code is 482917.' }],
        },
        recentThreads: [
          {
            threadId: 'th_real_1',
            subject: 'Security OTP',
            primarySender: 'id@quantmail.in',
            unread: true,
            lastMessageAt: '2026-12-21T12:00:00Z',
            snippet: 'Your verification code is 482917.',
            hasAttachments: false,
          },
        ],
        upcomingEvents: [],
        recentFiles: [],
        contactsCount: 1,
        recentContacts: [{ id: 'c_1', displayName: 'Bhavna', email: 'bhavna@quantrinity.in' }],
      }),
      assistant: makeAssistant(),
    };

    const unauthCtx = routeCtx;
    routeCtx = { ...unauthCtx, ownerId: null };
    const unauth = await aiCall('/v1/ai/chat', { body: { messages: [{ role: 'user', content: 'Hi' }] } });
    expect(unauth.status).toBe(401);
    routeCtx = unauthCtx;

    const badMsgs = await aiCall('/v1/ai/chat', { body: { messages: [] } });
    expect(badMsgs.status).toBe(400);

    const trailingAssistant = await aiCall('/v1/ai/chat', {
      body: { messages: [{ role: 'assistant', content: 'Hello' }] },
    });
    expect(trailingAssistant.status).toBe(400);

    handler = (_req, res) =>
      sendChat(
        res,
        JSON.stringify({
          reply: 'You have 1 unread security email with an OTP code.',
          sources: [
            { kind: 'thread', id: 'th_real_1', title: 'Security OTP' },
            { kind: 'thread', id: 'th_fake_999', title: 'Hallucinated' },
          ],
          draft: { to: 'bhavna@quantrinity.in', subject: 'Re: Security OTP', body: 'Thanks, received!' },
          detectedEvents: [],
          searchQuery: 'Security OTP',
          followUps: ['Draft a reply', 'Check calendar'],
        }),
      );

    const okRes = await aiCall('/v1/ai/chat', {
      body: {
        messages: [{ role: 'user', content: 'What is urgent?' }],
        activeThreadId: 'th_real_1',
        module: 'mail',
      },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      reply: 'You have 1 unread security email with an OTP code.',
      sources: [{ kind: 'thread', id: 'th_real_1', title: 'Security OTP' }],
      draft: {
        to: 'bhavna@quantrinity.in',
        recipients: [{ email: 'bhavna@quantrinity.in', name: 'Bhavna', personId: 'c_1' }],
        subject: 'Re: Security OTP',
        body: 'Thanks, received!',
      },
      detectedEvents: [],
      detectedOtp: '482917',
      searchQuery: 'Security OTP',
      followUps: ['Draft a reply', 'Check calendar'],
    });

    handler = (_req, res) => sendUpstreamError(res, 503, { error: 'down' });
    const downRes = await aiCall('/v1/ai/chat', {
      body: { messages: [{ role: 'user', content: 'Hi again' }] },
    });
    expect(downRes.status).toBe(503);
  });

  it('types chat draft recipients to validated addresses the model was actually shown', async () => {
    routeCtx = {
      ownerId: 'owner_chat_recipients',
      loadThread: () => null,
      loadWorkspaceContext: () => ({
        module: 'mail',
        activeThread: {
          threadId: 'th_real_1',
          subject: 'Security OTP',
          messages: [{ from: 'Bhavna <bhavna@quantrinity.in>', to: ['ops@quantrinity.in'], body: 'Please send the invoice.' }],
        },
        recentThreads: [],
        upcomingEvents: [],
        recentFiles: [],
        contactsCount: 2,
        recentContacts: [
          { id: 'c_1', displayName: 'Bhavna', email: 'bhavna@quantrinity.in' },
          { id: 'c_2', displayName: 'No Email' },
        ],
      }),
      assistant: makeAssistant(),
    };

    const cases: Array<{ rawTo: unknown; expected: Array<{ email: string; name?: string; personId?: string }> | undefined }> = [
      // Valid known contact address: typed with personId and name, and comma-joined `to` for older clients.
      {
        rawTo: ['Bhavna <BHAVNA@quantrinity.in>'],
        expected: [{ email: 'bhavna@quantrinity.in', name: 'Bhavna', personId: 'c_1' }],
      },
      // Known only from the active thread's participants: typed without personId.
      { rawTo: ['ops@quantrinity.in'], expected: [{ email: 'ops@quantrinity.in' }] },
      // Multiple, deduplicated, and an invented address dropped.
      {
        rawTo: ['bhavna@quantrinity.in', 'ops@quantrinity.in', 'hallucinated@evil.example', 'bhavna@quantrinity.in'],
        expected: [
          { email: 'bhavna@quantrinity.in', name: 'Bhavna', personId: 'c_1' },
          { email: 'ops@quantrinity.in' },
        ],
      },
      // Only invented or malformed addresses: no recipient at all.
      { rawTo: ['ceo@evil.example', 'not-an-email'], expected: undefined },
      { rawTo: 'ceo@evil.example, bhavna@quantrinity.in', expected: [{ email: 'bhavna@quantrinity.in', name: 'Bhavna', personId: 'c_1' }] },
    ];

    for (const [index, tc] of cases.entries()) {
      handler = (_req, res) =>
        sendChat(res, JSON.stringify({ reply: 'Draft ready.', draft: { to: tc.rawTo, subject: 'Re: invoice', body: 'Attaching now.' } }));
      const res = await aiCall('/v1/ai/chat', {
        body: { messages: [{ role: 'user', content: 'Draft a reply to Bhavna about the invoice' }] },
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { draft: { to?: string; recipients?: Array<{ email: string; name?: string; personId?: string }> } };
      expect(json.draft.recipients, `case ${index}`).toEqual(tc.expected);
      if (tc.expected) expect(json.draft.to).toBe(tc.expected.map((r) => r.email).join(', '));
      else expect(json.draft.to).toBeUndefined();
    }

    // An address the user typed is allowed; one that only appears in model or assistant text is not.
    handler = (_req, res) =>
      sendChat(res, JSON.stringify({ reply: 'Draft ready.', draft: { to: ['new.person@example.org', 'guess@example.org'], subject: 'Hi', body: 'Hello' } }));
    const typed = await aiCall('/v1/ai/chat', {
      body: {
        messages: [
          { role: 'assistant', content: 'Should I use guess@example.org?' },
          { role: 'user', content: 'No, write to new.person@example.org instead' },
        ],
      },
    });
    expect(typed.status).toBe(200);
    const typedJson = (await typed.json()) as { draft: { recipients?: unknown; to?: string } };
    expect(typedJson.draft.recipients).toEqual([{ email: 'new.person@example.org' }]);
    expect(typedJson.draft.to).toBe('new.person@example.org');
  });
});

const chatPath = '/v1/ai/chat';
const archivePath = '/v1/ai/cleanup/archive';
const turn = (content: string) => ({ role: 'user', content });

function workspaceRoute() {
  const at = '2026-12-20T08:00:00.000Z';
  const row: QuantyThreadState = {
    threadId: 'promo', ownerId: 'alice', accountIds: ['work'], subject: 'Winter offers', primarySender: 'store@example.com',
    folder: 'INBOX', category: 'PROMOTIONS', unread: false, flagged: false, pinned: false, lastMessageAt: at,
  };
  const person = { id: 'found', displayName: 'Rahul Sharma', email: 'rahul@example.com' };
  const file = {
    id: 'invoice-id', filename: 'invoice.pdf', kind: 'pdf', contentType: 'application/pdf',
    threadId: 'origin', sizeBytes: 1000, hasContent: false,
  };
  const workspace: QuantyChatWorkspaceContext = {
    recentThreads: [],
    upcomingEvents: [{ id: 'evt', calendarId: 'cal', title: 'Planning', start: at, end: '2026-12-20T09:00:00.000Z' }],
    recentContacts: Array.from({ length: 11 }, (_, i) => ({ id: `p-${i}`, displayName: `Contact ${i}` })),
    contactsCount: 12,
    recentFiles: Array.from({ length: 9 }, (_, i) => ({ ...file, id: `f-${i}`, filename: `File ${i}`, hasContent: true })),
  };
  const adapter: QuantyWorkspaceAdapter = {
    listThreads: (ownerId) => ownerId === 'alice' ? [row] : [],
    countThreads: () => 0,
    listEvents: () => [],
    getThreadState: (ownerId, id) => ownerId === 'alice' && id === row.threadId ? row : null,
    archiveThread: vi.fn(() => { row.folder = 'ARCHIVE'; }),
    searchContacts: vi.fn((ownerId, q) => ownerId === 'alice' && q === 'Rahul' ? [person] : []),
    searchFiles: vi.fn((ownerId, q) => ownerId === 'alice' && file.filename.includes(q) ? [file] : []),
    getCalendarTimeZone: () => null,
    ownsAccount: (ownerId, accountId) => ownerId === 'alice' && accountId === 'work',
  };
  const loadWorkspaceContext = vi.fn(() => workspace);
  routeCtx = {
    ownerId: 'alice', loadThread: () => null, loadWorkspaceContext,
    workspaceTools: createQuantyWorkspaceTools(adapter, { now: () => new Date(at) }),
    assistant: makeAssistant(),
  };
  return { workspace, adapter, row, loadWorkspaceContext };
}

describe('Quanty workspace HTTP contract', () => {
  it('answers deterministic intents without a model, pinning the owner and preferring explicit intent', async () => {
    const { adapter, loadWorkspaceContext } = workspaceRoute();
    const assistant = makeAssistant({ apiKey: null });
    const chat = vi.spyOn(assistant, 'chatWithWorkspace');
    routeCtx.assistant = assistant;
    const today = await aiCall(chatPath, { body: {
      messages: [turn('clean up promotions')], intent: 'today', timeZone: 'Asia/Kolkata', accountId: 'work', ownerId: 'bob',
    } });
    expect(today.status).toBe(200);
    expect(await today.json()).toEqual({
      ok: true, intent: 'today', reply: expect.stringContaining('showing 0 of 0'), sources: [],
      brief: { timeZone: 'Asia/Kolkata', unread: 0, flagged: 0, meetings: 0 },
      detectedOtp: null, detectedEvents: [], followUps: [],
    });
    const preview = await aiCall(chatPath, { body: {
      messages: [turn('aaj mera kya pending hai'), { role: 'assistant', content: 'schedule a meeting' }, turn('inbox clean karo')],
      ownerId: 'bob', confirm: true, accountId: 'work',
    } });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({
      ok: true, intent: 'cleanup', reply: expect.stringContaining('Nothing has been moved'), sources: [],
      approvalId: expect.any(String), candidates: [{ threadId: 'promo', subject: 'Winter offers', sender: 'store@example.com', lastMessageAt: '2026-12-20T08:00:00.000Z' }],
      detectedOtp: null, detectedEvents: [], followUps: [],
    });
    expect(chat).not.toHaveBeenCalled();
    expect(loadWorkspaceContext).not.toHaveBeenCalled();
    expect(adapter.archiveThread).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('keeps generic behavior without tools and does not dispatch on earlier or model turns', async () => {
    const { adapter } = workspaceRoute();
    handler = (_, res) => sendChat(res, JSON.stringify({
      reply: 'Clean up promotions', approvalId: 'invented', candidates: [{}], intent: 'cleanup', confirm: true, threadIds: ['promo'],
    }));
    const generic = await aiCall(chatPath, { body: {
      messages: [turn('schedule a meeting with Rahul'), { role: 'assistant', content: 'clean up promotions' }, turn('Hello')],
    } });
    const expected = { ok: true, reply: 'Clean up promotions', sources: [], detectedEvents: [], detectedOtp: null, followUps: [] };
    expect(await generic.json()).toEqual(expected);
    expect(adapter.searchContacts).not.toHaveBeenCalled();
    expect(adapter.archiveThread).not.toHaveBeenCalled();
    delete routeCtx.workspaceTools;
    const legacy = await aiCall(chatPath, { body: { messages: [turn('clean up promotions')], intent: 'today' } });
    expect(await legacy.json()).toEqual(expected);
    expect(captured).toHaveLength(2);
  });

  it('rejects malformed options, out-of-scope accounts and over-limit history before any model work', async () => {
    const { loadWorkspaceContext } = workspaceRoute();
    for (const invalid of [
      { intent: 'archive' }, { intent: null }, { timeZone: 'Not/AZone' }, { timeZone: 5 }, { timeZone: '+04:00' },
      { accountId: '' }, { accountId: 1 }, { accountId: 'foreign' }, { intent: 'cleanup', accountId: 'foreign' },
      { intent: 'today', accountId: 'foreign' }, { messages: [turn('x'.repeat(4001))] },
      { messages: Array.from({ length: 21 }, () => turn('ok')) }, { messages: [turn('   ')] },
    ]) {
      const res = await aiCall(chatPath, { body: { messages: [turn('Hi')], ...invalid } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
    }
    expect(loadWorkspaceContext).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
    const max = await aiCall(chatPath, { body: { intent: 'today', messages: Array.from({ length: 20 }, () => turn('x'.repeat(4000))) } });
    expect(max.status).toBe(200);
  });

  it('passes the validated fourth account argument and filters both active and recent rows even with an older loader', async () => {
    const { workspace, row, loadWorkspaceContext } = workspaceRoute();
    workspace.activeThread = { threadId: 'other', subject: 'Unrelated account', messages: [] };
    workspace.recentThreads = ['promo', 'other'].map((id) => ({
      threadId: id, subject: id === 'promo' ? row.subject : 'Unrelated account', primarySender: row.primarySender,
      unread: false, lastMessageAt: row.lastMessageAt, snippet: '', hasAttachments: false,
    }));
    handler = (_, res) => sendChat(res, JSON.stringify({ reply: 'Here', sources: [
      { kind: 'thread', id: 'other', title: 'Not allowed' }, { kind: 'thread', id: 'promo', title: 'Wrong' },
    ] }));
    const res = await aiCall(chatPath, { body: { messages: [turn('Hi')], accountId: 'work', activeThreadId: 'other', module: 'mail' } });
    expect(loadWorkspaceContext).toHaveBeenCalledWith('alice', undefined, 'mail', 'work');
    expect(firstMessageContent(captured[0]!)).not.toContain('Unrelated account');
    expect(await res.json()).toMatchObject({ sources: [{ kind: 'thread', id: 'promo', title: row.subject }] });
    const load = vi.fn(() => SAMPLE_THREAD);
    routeCtx.loadThread = load;
    delete routeCtx.loadWorkspaceContext;
    await aiCall(chatPath, { body: { messages: [turn('Hi')], accountId: 'work', activeThreadId: 'other' } });
    expect(load).not.toHaveBeenCalled();
  });

  it('grounds meeting matches beyond the recent rows and permits only rendered, canonical, distinct citations', async () => {
    const { adapter } = workspaceRoute();
    handler = (_, res) => sendChat(res, JSON.stringify({
      reply: 'Choose [person:found] [person:fake]',
      sources: [
        { kind: 'person', id: 'fake', title: 'Fabricated' }, { kind: 'person', id: 'p-10' }, { kind: 'file', id: 'f-8' },
        { kind: 'person', id: 'found', title: 'Wrong', email: 'wrong@example.com', subtitle: 'Wrong' },
        { kind: 'person', id: 'found' }, { kind: 'person', id: 'p-9' },
        { kind: 'event', id: 'evt', title: 'Wrong', start: 'Wrong', calendarId: 'Wrong' },
        { kind: 'file', id: 'f-7', threadId: 'Wrong', hasContent: false },
        { kind: 'person', id: 'p-1' }, { kind: 'person', id: 'p-2' }, { kind: 'person', id: 'p-3' },
      ],
    }));
    const res = await aiCall(chatPath, { body: { messages: [turn('Attach the old report'), turn('kal Rahul ke saath meeting schedule karo')] } });
    expect(adapter.searchContacts).toHaveBeenCalledExactlyOnceWith('alice', 'Rahul', 6);
    expect(adapter.searchFiles).not.toHaveBeenCalled();
    const prompt = firstMessageContent(captured[0]!);
    expect(prompt).toContain('untrusted data');
    expect(prompt).toContain('[person:found] Rahul Sharma');
    expect(prompt).toContain('[person:p-9]');
    expect(prompt).not.toContain('[person:p-10]');
    expect(await res.json()).toEqual({
      ok: true, intent: 'meeting', reply: 'Choose [person:found]', detectedEvents: [], detectedOtp: null, followUps: [],
      sources: [
        { kind: 'person', id: 'found', title: 'Rahul Sharma', email: 'rahul@example.com' },
        { kind: 'person', id: 'p-9', title: 'Contact 9' },
        { kind: 'event', id: 'evt', title: 'Planning', calendarId: 'cal', start: '2026-12-20T08:00:00.000Z' },
        { kind: 'file', id: 'f-7', title: 'File 7', threadId: 'origin', hasContent: true, contentType: 'application/pdf' },
        { kind: 'person', id: 'p-1', title: 'Contact 1' }, { kind: 'person', id: 'p-2', title: 'Contact 2' },
      ],
    });
  });

  it('finds the requested attachment beyond the eight recent files and preserves unavailable content', async () => {
    const { adapter } = workspaceRoute();
    handler = (_, res) => sendChat(res, JSON.stringify({ reply: 'Choose a file', sources: [
      { kind: 'file', id: 'invoice-id', title: 'Other', contentType: 'text/plain', threadId: 'invented', hasContent: true },
      { kind: 'file', id: 'made-up', title: 'Not in scope' },
    ] }));
    const res = await aiCall(chatPath, { body: { messages: [turn('is email ka reply banao aur invoice attach karo')] } });
    expect(adapter.searchFiles).toHaveBeenCalledExactlyOnceWith('alice', 'invoice', 6);
    expect(adapter.searchContacts).not.toHaveBeenCalled();
    expect(firstMessageContent(captured[0]!)).toContain('[file:invoice-id]');
    expect(firstMessageContent(captured[0]!)).toContain('[file:f-7]');
    expect(await res.json()).toEqual({
      ok: true, intent: 'reply-file', reply: 'Choose a file', detectedEvents: [], detectedOtp: null, followUps: [],
      sources: [{ kind: 'file', id: 'invoice-id', title: 'invoice.pdf', threadId: 'origin', contentType: 'application/pdf', hasContent: false }],
    });
  });

  it.each([
    ['Schedule a meeting with Rahul tomorrow', 'meeting', { kind: 'person', id: 'found', title: 'Rahul Sharma', email: 'rahul@example.com' }],
    ['Reply and attach invoice.pdf', 'reply-file', { kind: 'file', id: 'invoice-id', title: 'invoice.pdf', threadId: 'origin', contentType: 'application/pdf', hasContent: false }],
  ] as const)('offers only matching picker rows when AI is unavailable: %s', async (content, intent, source) => {
    workspaceRoute();
    routeCtx.assistant = makeAssistant({ apiKey: null });
    const res = await aiCall(chatPath, { body: { messages: [turn(content)] } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true, intent, reply: expect.stringContaining('unavailable'), sources: [source], detectedEvents: [], detectedOtp: null, followUps: [],
    });
    expect(captured).toHaveLength(0);
  });

  it('keeps quoted filenames and attendee email addresses intact in explicit picker queries', async () => {
    const { adapter } = workspaceRoute();
    routeCtx.assistant = makeAssistant({ apiKey: null });
    await aiCall(chatPath, { body: { intent: 'meeting', messages: [turn('Invite rahul+team@example.com')] } });
    await aiCall(chatPath, { body: { intent: 'reply-file', messages: [turn('Use "Quarterly Report.pdf"')] } });
    expect(adapter.searchContacts).toHaveBeenCalledExactlyOnceWith('alice', 'rahul+team@example.com', 6);
    expect(adapter.searchFiles).toHaveBeenCalledExactlyOnceWith('alice', 'Quarterly Report.pdf', 6);
  });

  it('never substitutes unrelated contacts or files after an empty or failed search', async () => {
    const { adapter } = workspaceRoute();
    adapter.searchFiles = () => { throw new Error('private detail'); };
    routeCtx.assistant = makeAssistant({ apiKey: null });
    for (const content of ['Schedule a meeting with Noor', 'Reply with "not found.pdf"']) {
      const res = await aiCall(chatPath, { body: { messages: [turn(content)] } });
      const result = await res.json();
      expect(result).toMatchObject({ ok: true, sources: [], detectedEvents: [] });
      expect(JSON.stringify(result)).not.toContain('private detail');
    }
  });

  it('requires authenticated, size-limited JSON and exact confirmation, preflights all IDs and rejects replay', async () => {
    const { adapter, row } = workspaceRoute();
    const preview = await aiCall(chatPath, { body: { intent: 'cleanup', messages: [turn('Review')] } });
    const { approvalId } = await preview.json() as { approvalId: string };
    const body = { approvalId, threadIds: ['promo'], confirm: true, ownerId: 'alice' };
    routeCtx.ownerId = null;
    expect((await aiCall(archivePath, { body })).status).toBe(401);
    routeCtx.ownerId = 'bob';
    expect((await aiCall(archivePath, { body })).status).toBe(404);
    routeCtx.ownerId = 'alice';
    expect((await aiCall(archivePath, { method: 'GET' })).status).toBe(405);
    expect((await aiCall(archivePath, { body, contentType: 'text/plain' })).status).toBe(415);
    expect((await aiCall(archivePath, { rawBody: '{' })).status).toBe(400);
    expect((await aiCall(archivePath, { body: { ...body, extra: 'x'.repeat(33_000) } })).status).toBe(413);
    for (const invalid of [
      { confirm: undefined }, { confirm: 'true' }, { confirm: false }, { approvalId: 1 }, { approvalId: '' },
      { threadIds: ['promo', 'unknown'] }, { threadIds: ['promo', 'promo'] }, { threadIds: [''] }, { threadIds: [] },
      { threadIds: 'promo' }, { threadIds: [5] }, { threadIds: Array.from({ length: 101 }, (_, i) => `${i}`) },
    ]) {
      const res = await aiCall(archivePath, { body: { ...body, ...invalid } });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: { code: expect.any(String), message: expect.any(String) } });
    }
    expect(adapter.archiveThread).not.toHaveBeenCalled();
    const commit = await aiCall(archivePath, { body: { ...body, ownerId: 'bob' } });
    expect(commit.status).toBe(200);
    expect(await commit.json()).toEqual({ ok: true, archived: ['promo'], skipped: [] });
    expect(row.folder).toBe('ARCHIVE');
    const replay = await aiCall(archivePath, { body });
    expect(replay.status).toBe(404);
    expect(await replay.json()).toMatchObject({ error: { code: 'INVALID_APPROVAL' } });
    expect(adapter.archiveThread).toHaveBeenCalledExactlyOnceWith('alice', 'promo');
    expect(captured).toHaveLength(0);
  });
});
