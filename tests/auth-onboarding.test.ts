import { describe, expect, it, afterEach } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

describe('QuantMail Auth & Onboarding REST API', () => {
  const activeServers: QuantMailServerInstance[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv) await srv.close();
    }
  });

  const testEmail = 'alex.founder@quantrinity.in';
  const testHandle = 'alex';

  it('checks handle availability, signs up with OTP verification, and provisions mailbox with welcome email', async () => {
    const server = createQuantMailServer({
      authSecret: 'test-auth-secret-1234567890123456',
    });
    activeServers.push(server);
    const { url } = await server.listen(0, '127.0.0.1');

    // 1. Check handle availability
    const res = await fetch(`${url}/v1/auth/check-handle?handle=alex`);
    expect(res.status).toBe(200);
    const checkAlex = (await res.json()) as { available: boolean; handle: string };
    expect(checkAlex.available).toBe(true);
    expect(checkAlex.handle).toBe('alex');

    // Test reserved word
    const resAdmin = await fetch(`${url}/v1/auth/check-handle?handle=admin`);
    expect(resAdmin.status).toBe(200);
    const checkAdmin = (await resAdmin.json()) as { available: boolean };
    expect(checkAdmin.available).toBe(false);

    // 2. Start signup
    const startRes = await fetch(`${url}/v1/auth/signup/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: testEmail }),
    });
    expect(startRes.status).toBe(200);
    const startBody = (await startRes.json()) as { ok: boolean; code?: string };
    expect(startBody.ok).toBe(true);
    expect(startBody.code).toBeDefined();
    expect(startBody.code?.length).toBe(6);

    // 3. Verify OTP code
    const verifyRes = await fetch(`${url}/v1/auth/signup/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: testEmail, code: startBody.code }),
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as { ok: boolean; verificationToken: string };
    expect(verifyBody.ok).toBe(true);
    expect(verifyBody.verificationToken).toBeDefined();
    const verificationToken = verifyBody.verificationToken;

    // 4. Complete signup
    const completeRes = await fetch(`${url}/v1/auth/signup/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        verificationToken,
        handle: testHandle,
        displayName: 'Alex Founder',
        password: 'Correct-Horse-Battery-Staple-2026',
      }),
    });
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as {
      token: string;
      user: { id: string; email: string; handle: string; displayName: string; name: string };
      account: { accountId: string; email: string };
    };
    expect(completeBody.token).toBeDefined();
    expect(completeBody.user.handle).toBe('alex');
    expect(completeBody.user.displayName).toBe('Alex Founder');
    expect(completeBody.user.name).toBe('Alex Founder');
    expect(completeBody.account.email).toBe('alex@quantmail.in');

    // 5. Verify handle is now taken
    const recheckRes = await fetch(`${url}/v1/auth/check-handle?handle=alex`);
    const recheckBody = (await recheckRes.json()) as { available: boolean };
    expect(recheckBody.available).toBe(false);

    // 6. Verify welcome email was seeded into their inbox (both by user.id and by handle)
    const threadsRes = await fetch(`${url}/v1/mail/threads?ownerId=${completeBody.user.id}`, {
      headers: { authorization: `Bearer ${completeBody.token}` },
    });
    expect(threadsRes.status).toBe(200);
    const threadsData = (await threadsRes.json()) as { threads: Array<{ subject: string; primarySender: string }> };
    expect(threadsData.threads.length).toBeGreaterThanOrEqual(1);
    expect(threadsData.threads[0]?.primarySender).toContain('founder@quantmail.in');

    const threadsByHandleRes = await fetch(`${url}/v1/mail/threads?ownerId=${testHandle}`, {
      headers: { authorization: `Bearer ${completeBody.token}` },
    });
    expect(threadsByHandleRes.status).toBe(200);
    const threadsByHandle = (await threadsByHandleRes.json()) as { threads: Array<{ subject: string; primarySender: string }> };
    expect(threadsByHandle.threads.length).toBeGreaterThanOrEqual(1);
    expect(threadsByHandle.threads[0]?.primarySender).toContain('founder@quantmail.in');

    // 7. Test Login endpoint
    const loginRes = await fetch(`${url}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        identifier: 'alex',
        password: 'Correct-Horse-Battery-Staple-2026',
      }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as {
      token: string;
      user: { handle: string; displayName: string; name: string };
    };
    expect(loginBody.token).toBeDefined();
    expect(loginBody.user.handle).toBe('alex');
    expect(loginBody.user.displayName).toBe('Alex Founder');
    expect(loginBody.user.name).toBe('Alex Founder');

    // 8. Test /v1/auth/me
    const meRes = await fetch(`${url}/v1/auth/me`, {
      headers: { authorization: `Bearer ${loginBody.token}` },
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as { user: { handle: string; displayName: string; name: string } };
    expect(meBody.user.handle).toBe('alex');
    expect(meBody.user.displayName).toBe('Alex Founder');
    expect(meBody.user.name).toBe('Alex Founder');
  });
});
