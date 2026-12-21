import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalGrantStore,
  createQuantMailServer,
  CredentialVault,
  evaluateDomainDnsRecords,
  InMemoryMoxClient,
  MAIL_PROVIDER_CATALOG,
  MoxWebApiClient,
  MultiAccountSyncEngine,
  parseRawEmail,
  scanEmailForPhishing,
  signMoxWebhookPayload,
  SmartInboxEngine,
  verifyMoxWebhookSignature,
  type QuantMailServerInstance,
} from '../src/index.js';

const activeServers: QuantMailServerInstance[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.close();
    }
  }
});

describe('Mox Adapter: HMAC-SHA256 Webhooks, RFC 5322 Parser, DNS Validator & WebAPI Client', () => {
  it('verifies Mox inbound webhook HMAC-SHA256 signatures in constant time and fails closed on tampering', () => {
    const secret = 'mox-whsec-9f8e7d6c5b4a3210';
    const rawPayload = JSON.stringify({ event: 'incoming', domain: 'quantmail.in', size: 1284 });

    const prefixedSig = signMoxWebhookPayload(rawPayload, secret, { prefix: 'sha256=' });
    const rawHexSig = signMoxWebhookPayload(rawPayload, secret, { prefix: '' });

    expect(verifyMoxWebhookSignature(rawPayload, prefixedSig, secret).valid).toBe(true);
    expect(verifyMoxWebhookSignature(rawPayload, rawHexSig, secret).valid).toBe(true);

    // Tampered payload must fail
    const tampered = verifyMoxWebhookSignature(`${rawPayload} `, prefixedSig, secret);
    expect(tampered.valid).toBe(false);
    expect(tampered.reason).toBe('SIGNATURE_MISMATCH');

    // Wrong secret must fail
    const wrongSecret = verifyMoxWebhookSignature(rawPayload, prefixedSig, 'wrong-secret');
    expect(wrongSecret.valid).toBe(false);
    expect(wrongSecret.reason).toBe('SIGNATURE_MISMATCH');

    // Malformed / short signature must fail cleanly without throwing
    const malformed = verifyMoxWebhookSignature(rawPayload, 'sha256=deadbeef', secret);
    expect(malformed.valid).toBe(false);
    expect(malformed.reason).toBe('MALFORMED_SIGNATURE_FORMAT');

    // Timestamp anti-replay window
    const nowMs = Date.UTC(2026, 10, 20, 12, 0, 0);
    const tsSec = Math.floor(nowMs / 1000);
    const tsSig = signMoxWebhookPayload(rawPayload, secret, { timestampSec: tsSec });
    expect(verifyMoxWebhookSignature(rawPayload, tsSig, secret, { timestampSec: tsSec, nowMs }).valid).toBe(true);

    const expiredCheck = verifyMoxWebhookSignature(rawPayload, tsSig, secret, {
      timestampSec: tsSec,
      nowMs: nowMs + 600_000, // 10 minutes later (> 300s default window)
    });
    expect(expiredCheck.valid).toBe(false);
    expect(expiredCheck.reason).toBe('TIMESTAMP_OUT_OF_WINDOW');
  });

  it('parses complex RFC 5322 raw emails with folded headers, RFC 2047 subject, References, and multipart MIME', () => {
    const rawEmail = [
      'From: "Arpita, Founder" <arpita@quantmail.in>',
      'To: Engineering Lead <eng@quantrinity.in>, ops@quantrinity.in',
      'Cc: "Security Desk" <sec@quantmail.in>',
      'Subject: =?UTF-8?B?UXVhbnRNYWlsIHYzLjAgTGF1bmNo?=',
      '  Roadmap Update',
      'Message-ID: <msg-003@quantmail.in>',
      'In-Reply-To: <msg-002@quantrinity.in>',
      'References: <msg-001@quantmail.in>',
      ' <msg-002@quantrinity.in>',
      'Date: Thu, 19 Nov 2026 19:45:00 +0000',
      'List-Unsubscribe: <mailto:unsub@quantmail.in>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary="quant-boundary-42"',
      '',
      '--quant-boundary-42',
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Hello team=2C',
      'Mox sovereign mail is live on quantmail.in!',
      '--quant-boundary-42',
      'Content-Type: text/html; charset="utf-8"',
      '',
      '<p>Hello team, <b>Mox sovereign mail</b> is live!</p>',
      '--quant-boundary-42--',
    ].join('\r\n');

    const parsed = parseRawEmail(rawEmail);
    expect(parsed.from?.name).toBe('Arpita, Founder');
    expect(parsed.from?.address).toBe('arpita@quantmail.in');
    expect(parsed.to.map((a) => a.address)).toEqual(['eng@quantrinity.in', 'ops@quantrinity.in']);
    expect(parsed.cc.map((a) => a.address)).toEqual(['sec@quantmail.in']);
    expect(parsed.subject).toBe('QuantMail v3.0 Launch Roadmap Update');
    expect(parsed.messageId).toBe('<msg-003@quantmail.in>');
    expect(parsed.inReplyTo).toBe('<msg-002@quantrinity.in>');
    expect(parsed.references).toEqual(['<msg-001@quantmail.in>', '<msg-002@quantrinity.in>']);
    expect(parsed.date).toBe('2026-11-19T19:45:00.000Z');
    expect(parsed.body).toContain('Hello team,');
    expect(parsed.body).toContain('Mox sovereign mail is live on quantmail.in!');
    expect(parsed.htmlBody).toContain('<b>Mox sovereign mail</b>');
    expect(parsed.listUnsubscribe).toBe('<mailto:unsub@quantmail.in>');
  });

  it('evaluates sovereign email DNS deliverability across MX, SPF, DKIM, DMARC, and MTA-STS', () => {
    const perfect = evaluateDomainDnsRecords('quantmail.in', {
      mx: ['10 mail.quantmail.in', '20 mx2.quantmail.in'],
      spf: 'v=spf1 mx ip4:129.154.10.20 -all',
      dkim: {
        selector: 'mox2026',
        record: 'v=DKIM1; k=ed25519; p=MCowBQYDK2VwAyEAu8x7b5c3d1e9f0a2b4c6d8e0f1a3b5c7d9e1f3a5b7c=',
      },
      dmarc: 'v=DMARC1; p=reject; rua=mailto:dmarc@quantmail.in; adkim=s; aspf=s',
      mtaSts: 'v=STSv1; id=20261119194800',
      mtaStsPolicy: ['version: STSv1', 'mode: enforce', 'mx: mail.quantmail.in', 'mx: mx2.quantmail.in', 'max_age: 604800'].join('\n'),
      tlsRpt: 'v=TLSRPTv1; rua=mailto:tlsrpt@quantmail.in',
    });

    expect(perfect.ready).toBe(true);
    expect(perfect.score).toBe(100);
    expect(perfect.grade).toBe('A+');
    expect(perfect.checks.mx.status).toBe('pass');
    expect(perfect.checks.spf.status).toBe('pass');
    expect(perfect.checks.dkim.status).toBe('pass');
    expect(perfect.checks.dmarc.status).toBe('pass');
    expect(perfect.checks.mtaSts.status).toBe('pass');
    expect(perfect.tlsRpt?.valid).toBe(true);

    const broken = evaluateDomainDnsRecords('misconfigured.example', {
      mx: ['10 192.0.2.55'], // IP literal forbidden by RFC 5321
      spf: ['v=spf1 +all', 'v=spf1 mx -all'], // Duplicate SPF PermError
      dkim: 'v=DKIM1; k=rsa; p=', // Revoked empty key
      dmarc: 'v=DMARC1; p=invalid',
      mtaSts: 'v=STSv1', // Missing id
    });

    expect(broken.ready).toBe(false);
    expect(broken.score).toBe(0);
    expect(broken.grade).toBe('F');
    expect(broken.checks.mx.status).toBe('fail');
    expect(broken.checks.spf.status).toBe('fail');
    expect(broken.checks.dkim.status).toBe('fail');
    expect(broken.checks.dmarc.status).toBe('fail');
    expect(broken.checks.mtaSts.status).toBe('fail');
  });

  it('sends mail through MoxWebApiClient using Basic Auth and honors InMemoryMoxClient suppressions', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody = '';

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = (init?.headers as Record<string, string>)['authorization'] ?? '';
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          MessageID: '<mox-live-1@quantmail.in>',
          Submissions: [{ QueueMsgID: 9001 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const client = new MoxWebApiClient({
      baseUrl: 'https://mail.quantmail.in:8080/',
      username: 'quantmail-webapi',
      password: 'super-secret-mox-password',
      fetchImpl: mockFetch,
    });

    const sent = await client.sendMessage({
      from: 'founder@quantmail.in',
      to: ['partner@example.com'],
      subject: 'Hello from Mox',
      text: 'Sovereign SMTP transmission',
    });

    expect(capturedUrl).toBe('https://mail.quantmail.in:8080/webapi/v0/Send');
    expect(capturedAuth).toBe(`Basic ${Buffer.from('quantmail-webapi:super-secret-mox-password').toString('base64')}`);
    expect(capturedBody).toContain('founder@quantmail.in');
    expect(sent.messageId).toBe('<mox-live-1@quantmail.in>');
    expect(sent.submitId).toBe('9001');

    const localMox = new InMemoryMoxClient();
    await localMox.addSuppression('bounced@example.com', 'hard-bounce');
    await expect(
      localMox.sendMessage({
        from: 'founder@quantmail.in',
        to: ['bounced@example.com'],
        subject: 'Should fail',
        text: 'Blocked by suppression list',
      }),
    ).rejects.toThrow(/suppression list/i);
  });
});

describe('MultiAccountSyncEngine: AES-256-GCM Credential Vault, Redaction, Cursors & Alias Resolution', () => {
  it('encrypts credentials with AES-256-GCM (12-byte IV, authTag, AAD accountId:ownerId) and never leaks secrets', () => {
    const masterKey = randomBytes(32);
    const vault = new CredentialVault({ masterKey });
    const sync = new MultiAccountSyncEngine({ vault });

    const oauthAccess = 'ya29.a0SECRET_GMAIL_ACCESS_TOKEN_9999';
    const oauthRefresh = '1//0gSECRET_GMAIL_REFRESH_TOKEN_8888';
    const imapPassword = 'UltraSecretImapPassword!2026';

    const moxAcc = sync.connectAccount({
      ownerId: 'usr_founder',
      provider: 'QUANT_MOX',
      email: 'arpita@quantmail.in',
      displayName: 'Arpita Quant',
      aliases: [{ email: 'founder@quantmail.in', displayName: 'Arpita Founder', isDefault: true, verified: true }],
      credentials: { moxApiKey: 'mox_live_secret_key_xyz' },
      initialCursor: { uidValidity: 1001, lastUid: 42 },
    });

    const gmailAcc = sync.connectAccount({
      ownerId: 'usr_founder',
      provider: 'GMAIL_OAUTH',
      email: 'arpita@gmail.com',
      displayName: 'Arpita Gmail',
      credentials: { accessToken: oauthAccess, refreshToken: oauthRefresh },
      initialCursor: { historyId: '998120' },
    });

    const outlookAcc = sync.connectAccount({
      ownerId: 'usr_founder',
      provider: 'OUTLOOK_GRAPH',
      email: 'arpita@outlook.com',
      credentials: { accessToken: 'msgraph_secret_token_777' },
      initialCursor: { deltaToken: 'delta_initial_v1' },
    });

    const imapAcc = sync.connectAccount({
      ownerId: 'usr_founder',
      provider: 'CUSTOM_IMAP',
      email: 'ops@customdomain.org',
      credentials: {
        imapHost: 'imap.customdomain.org',
        imapPort: 993,
        username: 'ops@customdomain.org',
        password: imapPassword,
        tls: true,
      },
      initialCursor: { uidValidity: 500, lastUid: 12 },
    });

    // Verify exact provider badge colors
    expect(moxAcc.badgeColor).toBe('#FF7A00');
    expect(gmailAcc.badgeColor).toBe('#EA4335');
    expect(outlookAcc.badgeColor).toBe('#0078D4');
    expect(imapAcc.badgeColor).toBe('#6B7280');
    expect(MAIL_PROVIDER_CATALOG.QUANT_MOX.badgeColor).toBe('#FF7A00');

    // Verify strict redaction across connectAccount, getAccount, listAccounts
    const serialized = JSON.stringify([moxAcc, gmailAcc, outlookAcc, imapAcc, sync.listAccounts('usr_founder')]);
    expect(serialized).not.toContain(oauthAccess);
    expect(serialized).not.toContain(oauthRefresh);
    expect(serialized).not.toContain(imapPassword);
    expect(serialized).not.toContain('mox_live_secret_key_xyz');
    expect(serialized).not.toContain('msgraph_secret_token_777');
    expect(serialized).not.toContain('ciphertextB64');

    // Verify AES-256-GCM envelope structure (12-byte IV = 24 hex, 16-byte tag = 32 hex) & AAD binding
    const env1 = sync.exportEncryptedEnvelope(gmailAcc.accountId, 'usr_founder');
    expect(env1.algorithm).toBe('aes-256-gcm');
    expect(env1.ivHex).toHaveLength(24);
    expect(env1.authTagHex).toHaveLength(32);

    // Same credentials encrypted again must produce a fresh random IV and ciphertext
    const env2 = vault.encrypt({ accessToken: oauthAccess, refreshToken: oauthRefresh }, gmailAcc.accountId, 'usr_founder');
    expect(env2.ivHex).not.toBe(env1.ivHex);
    expect(env2.ciphertextB64).not.toBe(env1.ciphertextB64);

    // Privileged decryption works ONLY with exact accountId + ownerId
    const decrypted = sync.decryptAccountCredentials(gmailAcc.accountId, 'usr_founder');
    expect(decrypted.accessToken).toBe(oauthAccess);
    expect(decrypted.refreshToken).toBe(oauthRefresh);

    // Swapping ownerId or accountId breaks AAD authentication!
    expect(() => vault.decrypt(env1, gmailAcc.accountId, 'usr_attacker')).toThrow(/CREDENTIAL_DECRYPTION_FAILED|authentication failed/i);
    expect(() => vault.decrypt(env1, 'acc_other', 'usr_founder')).toThrow(/CREDENTIAL_DECRYPTION_FAILED|authentication failed/i);

    // Tampering with ciphertext or auth tag breaks GCM verification!
    const rawCt = Buffer.from(env1.ciphertextB64, 'base64');
    rawCt[0] = (rawCt[0] ?? 0) ^ 0xff;
    expect(() =>
      vault.decrypt({ ...env1, ciphertextB64: rawCt.toString('base64') }, gmailAcc.accountId, 'usr_founder'),
    ).toThrow(/authentication failed/i);
  });

  it('tracks incremental sync cursors (historyId, deltaToken, uidValidity reset) and resolves dynamic From aliases', () => {
    const sync = new MultiAccountSyncEngine();
    const mox = sync.connectAccount({
      ownerId: 'usr_1',
      provider: 'QUANT_MOX',
      email: 'me@quantmail.in',
      displayName: 'Quant User',
      aliases: [
        { email: 'billing@quantmail.in', displayName: 'Quant Billing', verified: true },
        { email: 'unverified@quantmail.in', verified: false },
      ],
      credentials: { moxApiKey: 'key_1' },
      initialCursor: { uidValidity: 100, lastUid: 50 },
    });

    const gmail = sync.connectAccount({
      ownerId: 'usr_1',
      provider: 'GMAIL_OAUTH',
      email: 'me.personal@gmail.com',
      displayName: 'Personal Me',
      credentials: { accessToken: 'tok_1' },
      initialCursor: { historyId: '1000' },
    });

    const updatedGmail = sync.updateSyncCursor(gmail.accountId, 'usr_1', {
      historyId: '1045',
      syncedDeltaCount: 12,
    });
    expect(updatedGmail.syncCursor.historyId).toBe('1045');
    expect(updatedGmail.syncCursor.syncedMessageCount).toBe(12);
    expect(updatedGmail.syncCursor.requiresFullResync).toBe(false);

    // IMAP UIDVALIDITY change flags requiresFullResync = true
    const rotatedMox = sync.updateSyncCursor(mox.accountId, 'usr_1', { uidValidity: 101 });
    expect(rotatedMox.syncCursor.uidValidity).toBe(101);
    expect(rotatedMox.syncCursor.requiresFullResync).toBe(true);

    // Dynamic From resolution via inbound reply headers automatically selects matching alias
    const replyAlias = sync.resolveSenderIdentity({
      ownerId: 'usr_1',
      replyToHeaders: ['Quant Billing <billing@quantmail.in>'],
    });
    expect(replyAlias.email).toBe('billing@quantmail.in');
    expect(replyAlias.accountId).toBe(mox.accountId);
    expect(replyAlias.matchedBy).toBe('REPLY_HEADER_MATCH');

    // Explicit unowned or unverified alias MUST fail closed with 403
    expect(() =>
      sync.resolveSenderIdentity({ ownerId: 'usr_1', requestedFrom: 'ceo@othercompany.com' }),
    ).toThrow(/not a verified address or alias/i);
    expect(() =>
      sync.resolveSenderIdentity({ ownerId: 'usr_1', requestedFrom: 'unverified@quantmail.in' }),
    ).toThrow(/not a verified address or alias/i);
  });
});

describe('SmartInboxEngine: RFC 5322 Threading, Learned Overrides, Snooze, Scheduled Send & Phishing Scanner', () => {
  it('groups RFC 5322 References/In-Reply-To conversations including out-of-order deliveries', () => {
    const inbox = new SmartInboxEngine();

    // Child arrives BEFORE parent (out-of-order network delivery!)
    const child = inbox.ingestEmail({
      ownerId: 'usr_1',
      accountId: 'acc_mox',
      from: 'bob@partner.com',
      to: 'alice@quantmail.in',
      subject: 'Re: Architecture Review',
      body: 'Looks solid, let us ship Wave 1.',
      messageId: '<msg-2@partner.com>',
      inReplyTo: '<msg-1@quantmail.in>',
      references: ['<msg-1@quantmail.in>'],
      date: '2026-11-19T20:05:00Z',
    });

    // Parent arrives second
    const parent = inbox.ingestEmail({
      ownerId: 'usr_1',
      accountId: 'acc_mox',
      from: 'alice@quantmail.in',
      to: 'bob@partner.com',
      subject: 'Architecture Review',
      body: 'Sharing QuantMail RFC 5322 spec.',
      messageId: '<msg-1@quantmail.in>',
      date: '2026-11-19T20:00:00Z',
    });

    // Grandchild referencing both
    const grandchild = inbox.ingestEmail({
      ownerId: 'usr_1',
      accountId: 'acc_mox',
      from: 'alice@quantmail.in',
      to: 'bob@partner.com',
      subject: 'Re: Architecture Review',
      body: 'Deploying tonight!',
      messageId: '<msg-3@quantmail.in>',
      inReplyTo: '<msg-2@partner.com>',
      references: ['<msg-1@quantmail.in>', '<msg-2@partner.com>'],
      date: '2026-11-19T20:10:00Z',
    });

    expect(parent.thread.threadId).toBe(child.thread.threadId);
    expect(grandchild.thread.threadId).toBe(child.thread.threadId);
    expect(grandchild.thread.messageCount).toBe(3);
    // Chronologically sorted inside thread
    expect(grandchild.thread.messages.map((m) => m.messageId)).toEqual([
      '<msg-1@quantmail.in>',
      '<msg-2@partner.com>',
      '<msg-3@quantmail.in>',
    ]);
  });

  it('categorizes into 5 Smart Inbox categories and proves durable per-user learned sender overrides beat heuristics', () => {
    let persistedOverrides = [] as ReturnType<SmartInboxEngine['exportSenderOverrides']>;
    const inbox = new SmartInboxEngine({
      onOverridesChanged: (snapshot) => {
        persistedOverrides = snapshot;
      },
    });

    const promo1 = inbox.ingestEmail({
      ownerId: 'usr_a',
      accountId: 'acc_1',
      from: 'offers@favorite-vendor.com',
      to: 'a@quantmail.in',
      subject: '50% OFF Flash Sale — Exclusive Offer!',
      body: 'Shop now and save big! Click unsubscribe anytime.',
      listUnsubscribe: '<mailto:unsub@favorite-vendor.com>',
    });
    expect(promo1.classification.category).toBe('PROMOTIONS');
    expect(promo1.classification.focus).toBe('OTHER');
    expect(promo1.classification.source).toBe('HEURISTIC');

    const social = inbox.ingestEmail({
      ownerId: 'usr_a',
      accountId: 'acc_1',
      from: 'alerts@linkedin.com',
      to: 'a@quantmail.in',
      subject: 'Someone sent you a connection request',
      body: 'View your pending invitations on LinkedIn.',
    });
    expect(social.classification.category).toBe('SOCIAL');

    const update = inbox.ingestEmail({
      ownerId: 'usr_a',
      accountId: 'acc_1',
      from: 'billing@cloudhost.example',
      to: 'a@quantmail.in',
      subject: 'Your November Invoice #88412',
      body: 'Payment received. Receipt attached.',
    });
    expect(update.classification.category).toBe('UPDATES');

    const forum = inbox.ingestEmail({
      ownerId: 'usr_a',
      accountId: 'acc_1',
      from: 'dev@lists.ietf.org',
      to: 'a@quantmail.in',
      subject: '[RFC] Email threading draft discussion',
      body: 'Digest of today replies.',
      listId: '<ietf-mail.lists.ietf.org>',
    });
    expect(forum.classification.category).toBe('FORUMS');

    // User usr_a overrides offers@favorite-vendor.com -> PRIMARY
    inbox.setSenderCategoryOverride('usr_a', 'offers@favorite-vendor.com', 'PRIMARY');
    expect(persistedOverrides).toHaveLength(1);

    // Future promotional blast from same sender MUST land in PRIMARY / FOCUSED for usr_a!
    const promo2 = inbox.ingestEmail({
      ownerId: 'usr_a',
      accountId: 'acc_1',
      from: 'offers@favorite-vendor.com',
      to: 'a@quantmail.in',
      subject: '70% OFF Black Friday Flash Sale!',
      body: 'Limited time offer with coupon code SAVE70. Unsubscribe.',
      listUnsubscribe: '<mailto:unsub@favorite-vendor.com>',
    });
    expect(promo2.classification.category).toBe('PRIMARY');
    expect(promo2.classification.focus).toBe('FOCUSED');
    expect(promo2.classification.source).toBe('USER_OVERRIDE');

    // User usr_b is NOT affected by usr_a's override (strict per-user isolation)
    const promoForUserB = inbox.ingestEmail({
      ownerId: 'usr_b',
      accountId: 'acc_2',
      from: 'offers@favorite-vendor.com',
      to: 'b@quantmail.in',
      subject: '70% OFF Black Friday Flash Sale!',
      body: 'Limited time offer with coupon code SAVE70.',
      listUnsubscribe: '<mailto:unsub@favorite-vendor.com>',
    });
    expect(promoForUserB.classification.category).toBe('PROMOTIONS');
    expect(promoForUserB.classification.source).toBe('HEURISTIC');

    // Durability check: fresh engine hydrated from persistedOverrides retains override
    const restartedInbox = new SmartInboxEngine({ initialOverrides: persistedOverrides });
    const afterRestart = restartedInbox.classifyEmail({
      ownerId: 'usr_a',
      fromEmail: 'offers@favorite-vendor.com',
      subject: '80% OFF Mega Sale',
      body: 'Unsubscribe here',
      listUnsubscribe: '<mailto:unsub@favorite-vendor.com>',
    });
    expect(afterRestart.category).toBe('PRIMARY');
    expect(afterRestart.source).toBe('USER_OVERRIDE');
  });

  it('supports snooze wake-up, scheduled-send queue, and detects phishing/suspicious links accurately', async () => {
    let currentTime = new Date('2026-11-19T10:00:00.000Z');
    const inbox = new SmartInboxEngine({ now: () => currentTime });
    const mox = new InMemoryMoxClient();

    const clean = inbox.ingestEmail({
      ownerId: 'usr_1',
      accountId: 'acc_1',
      from: 'colleague@quantrinity.in',
      to: 'me@quantmail.in',
      subject: 'Coffee sync tomorrow?',
      body: 'Let me know if 11 AM works for our product review.',
    });
    expect(clean.phishing.verdict).toBe('SAFE');
    expect(clean.phishing.riskScore).toBe(0);

    // Snooze until 12:00Z
    const snoozed = inbox.snoozeThread('usr_1', clean.thread.threadId, '2026-11-19T12:00:00.000Z');
    expect(snoozed.folder).toBe('SNOOZED');
    expect(inbox.processDueSnoozes(new Date('2026-11-19T11:30:00.000Z'))).toHaveLength(0);

    const awakened = inbox.processDueSnoozes(new Date('2026-11-19T12:01:00.000Z'));
    expect(awakened).toHaveLength(1);
    expect(awakened[0]?.folder).toBe('INBOX');
    expect(awakened[0]?.unread).toBe(true);

    // Schedule outbound email for 14:00Z
    const scheduled = await inbox.queueOrSendEmail(
      {
        ownerId: 'usr_1',
        accountId: 'acc_1',
        from: 'me@quantmail.in',
        to: ['colleague@quantrinity.in'],
        subject: 'Confirmed for 11 AM',
        body: 'See you tomorrow!',
        scheduledAt: '2026-11-19T14:00:00.000Z',
      },
      mox,
    );
    expect(scheduled.status).toBe('SCHEDULED');
    expect(mox.deliveries).toHaveLength(0);

    // Advance clock to 14:05Z and flush scheduled sends
    currentTime = new Date('2026-11-19T14:05:00.000Z');
    const dispatched = await inbox.processDueScheduledSends(currentTime, mox);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.status).toBe('SENT');
    expect(mox.deliveries).toHaveLength(1);

    // A background failure stays visible through the slim, owner-scoped status getter.
    const doomed = await inbox.queueOrSendEmail(
      {
        ownerId: 'usr_1',
        accountId: 'acc_1',
        from: 'me@quantmail.in',
        to: ['colleague@quantrinity.in'],
        subject: 'Huge deck',
        body: 'attached',
        scheduledAt: '2026-11-19T14:10:00.000Z',
      },
      mox,
    );
    const doomedId = doomed.status === 'SCHEDULED' ? doomed.job.jobId : '';
    expect(inbox.getScheduledSendStatus('usr_1', doomedId)?.status).toBe('SCHEDULED');
    expect(inbox.getScheduledSendStatus('usr_2', doomedId)).toBeNull();
    const failingSender = Object.create(mox) as InMemoryMoxClient;
    failingSender.sendMessage = async () => {
      throw new Error('Message is 30.0 MB, too large for external delivery.');
    };
    currentTime = new Date('2026-11-19T14:11:00.000Z');
    await inbox.processDueScheduledSends(currentTime, failingSender);
    const failed = inbox.getScheduledSendStatus('usr_1', doomedId);
    expect(failed?.status).toBe('FAILED');
    expect(failed?.error).toMatch(/too large/);
    expect(failed).not.toHaveProperty('body');

    // Phishing scan on malicious email
    const phishReport = scanEmailForPhishing({
      from: {
        name: 'QuantMail Security <security@quantmail.in>',
        address: 'mailer@evil-drop.xyz',
        raw: '"QuantMail Security <security@quantmail.in>" <mailer@evil-drop.xyz>',
      },
      replyTo: [{ address: 'harvest@steal-creds.tk', raw: 'harvest@steal-creds.tk' }],
      subject: 'URGENT ACTION REQUIRED: Verify your account within 24 hours to avoid suspension',
      body: 'Confirm your password immediately at http://185.220.101.4/login or https://quantmai1-login.xyz/verify',
      htmlBody: '<a href="https://evil-drop.xyz/steal">https://quantmail.in/account/verify</a>',
      attachments: [{ filename: 'invoice.pdf.exe' }],
    });
    expect(phishReport.verdict).toBe('PHISHING');
    expect(phishReport.riskScore).toBeGreaterThanOrEqual(80);
    expect(phishReport.signals.map((s) => s.code)).toEqual(
      expect.arrayContaining([
        'URGENT_CREDENTIAL_LURE',
        'DISPLAY_NAME_EMAIL_SPOOF',
        'HTML_LINK_TEXT_MISMATCH',
        'IP_LITERAL_URL',
        'DANGEROUS_ATTACHMENT',
      ]),
    );
    expect(phishReport.suspiciousLinks.length).toBeGreaterThanOrEqual(2);
  });
});

describe('QuantMail Live HTTP Server & Fail-Closed Quanty MCP Approval Gate', () => {
  it('serves all v1 REST routes, enforces credential redaction, learns sender overrides, and fails closed on destructive mail_send MCP tool', async () => {
    const webhookSecret = 'mox-live-webhook-secret-2026';
    const moxClient = new InMemoryMoxClient();
    let clockNow = Date.UTC(2026, 10, 19, 20, 0, 0);
    const approvalGrants = new ApprovalGrantStore({ now: () => clockNow });

    const app = createQuantMailServer({
      moxClient,
      moxWebhookSecret: webhookSecret,
      approvalGrants,
    });
    activeServers.push(app);

    const { url } = await app.listen(0, '127.0.0.1');
    // /mcp/invoke requires an authenticated owner; the MCP calls below act as usr_founder.
    const mcpAuth = `Bearer ${app.developerApi.createApiKey('usr_founder', { name: 'MCP test key' }).token}`;

    // 1. GET /health
    const healthRes = await fetch(`${url}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { status: string; service: string };
    expect(healthJson.status).toBe('ok');
    expect(healthJson.service).toBe('quant-mail');

    // 2. POST /v1/accounts + GET /v1/accounts (strict credential redaction!)
    const secretToken = 'ya29.NEVER_LEAK_OVER_HTTP_TOKEN';
    const createAccRes = await fetch(`${url}/v1/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerId: 'usr_founder',
        provider: 'QUANT_MOX',
        email: 'founder@quantmail.in',
        displayName: 'Quant Founder',
        aliases: [{ email: 'press@quantmail.in', displayName: 'Quant Press', verified: true }],
        credentials: { moxApiKey: secretToken },
      }),
    });
    expect(createAccRes.status).toBe(201);
    const createAccText = await createAccRes.text();
    expect(createAccText).not.toContain(secretToken);
    const createdAccount = (JSON.parse(createAccText) as { account: { accountId: string; badgeColor: string } }).account;
    expect(createdAccount.badgeColor).toBe('#FF7A00');

    const listAccRes = await fetch(`${url}/v1/accounts?ownerId=usr_founder`);
    expect(listAccRes.status).toBe(200);
    const listAccText = await listAccRes.text();
    expect(listAccText).not.toContain(secretToken);
    expect(listAccText).toContain('founder@quantmail.in');

    // 3. POST /v1/mail/ingest (raw RFC 5322 promo email) + GET /v1/mail/threads
    const rawPromo1 = [
      'From: VIP Deals <deals@partner-cloud.com>',
      'To: founder@quantmail.in',
      'Subject: 40% OFF Flash Sale on Cloud GPUs',
      'Message-ID: <promo-1@partner-cloud.com>',
      'Date: Thu, 19 Nov 2026 19:50:00 +0000',
      'List-Unsubscribe: <mailto:unsub@partner-cloud.com>',
      '',
      'Limited time offer: save big on H200 clusters. Unsubscribe anytime.',
    ].join('\r\n');

    const ingest1Res = await fetch(`${url}/v1/mail/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerId: 'usr_founder',
        accountId: createdAccount.accountId,
        rawEmail: rawPromo1,
      }),
    });
    expect(ingest1Res.status).toBe(201);
    const ingest1 = (await ingest1Res.json()) as {
      thread: { threadId: string; category: string };
      classification: { category: string; source: string };
      phishing: { verdict: string };
    };
    expect(ingest1.classification.category).toBe('PROMOTIONS');
    expect(ingest1.classification.source).toBe('HEURISTIC');
    expect(ingest1.phishing.verdict).toBe('SAFE');

    // 4. PATCH /v1/mail/threads/:threadId/category -> reassigns & learns sender override!
    const patchRes = await fetch(`${url}/v1/mail/threads/${encodeURIComponent(ingest1.thread.threadId)}/category`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerId: 'usr_founder',
        category: 'PRIMARY',
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      thread: { category: string; focus: string };
      learnedOverride: { senderEmail: string; category: string };
    };
    expect(patchJson.thread.category).toBe('PRIMARY');
    expect(patchJson.thread.focus).toBe('FOCUSED');
    expect(patchJson.learnedOverride.senderEmail).toBe('deals@partner-cloud.com');

    // Next email from deals@partner-cloud.com via HMAC-signed Mox webhook lands in PRIMARY automatically!
    const webhookBody = JSON.stringify({
      Version: 0,
      From: [{ Name: 'VIP Deals', Address: 'deals@partner-cloud.com' }],
      To: [{ Address: 'founder@quantmail.in' }],
      CC: [],
      Subject: '60% OFF Flash Sale — Round 2',
      MessageID: '<promo-2@partner-cloud.com>',
      Date: 'Thu, 19 Nov 2026 19:55:00 +0000',
      Text: 'Exclusive deal for QuantOS.',
      HTML: '',
      Structure: { ContentType: 'text/plain', Parts: [] },
      Meta: {
        MsgID: 2,
        MailFrom: 'deals@partner-cloud.com',
        MailFromValidated: true,
        MsgFromValidated: true,
        RcptTo: 'founder@quantmail.in',
        DKIMVerifiedDomains: [],
        RemoteIP: '192.0.2.1',
        MailboxName: 'INBOX',
        Automated: false,
      },
    });

    // Bad HMAC signature fails closed with 401
    const badWebhookRes = await fetch(`${url}/v1/webhooks/mox`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mox-signature': 'sha256=0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: webhookBody,
    });
    expect(badWebhookRes.status).toBe(401);

    // Valid HMAC signature succeeds and applies learned override (PRIMARY / USER_OVERRIDE)
    const webhookTs = Math.floor(Date.now() / 1000);
    const validSig = signMoxWebhookPayload(webhookBody, webhookSecret, { timestampSec: webhookTs });
    const goodWebhookRes = await fetch(`${url}/v1/webhooks/mox`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mox-signature': validSig,
        'x-mox-timestamp': String(webhookTs),
      },
      body: webhookBody,
    });
    expect(goodWebhookRes.status).toBe(201);
    const goodWebhookJson = (await goodWebhookRes.json()) as {
      classification: { category: string; source: string };
    };
    expect(goodWebhookJson.classification.category).toBe('PRIMARY');
    expect(goodWebhookJson.classification.source).toBe('USER_OVERRIDE');

    // Filter threads via GET /v1/mail/threads
    const threadsRes = await fetch(
      `${url}/v1/mail/threads?ownerId=usr_founder&accountId=${encodeURIComponent(createdAccount.accountId)}&category=PRIMARY&folder=INBOX&q=Round%202`,
    );
    expect(threadsRes.status).toBe(200);
    const threadsJson = (await threadsRes.json()) as { threads: Array<{ subject: string }>; total: number };
    expect(threadsJson.total).toBe(1);
    expect(threadsJson.threads[0]?.subject).toContain('Round 2');

    // 5. POST /v1/mail/drafts and POST /v1/mail/send (scheduledAt)
    const draftRes = await fetch(`${url}/v1/mail/drafts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerId: 'usr_founder',
        accountId: createdAccount.accountId,
        from: 'press@quantmail.in',
        to: ['journalist@technews.example'],
        subject: 'QuantMail Sovereign Launch',
        body: 'Embargo lifts Monday.',
      }),
    });
    expect(draftRes.status).toBe(201);
    const draftJson = (await draftRes.json()) as { draft: { draftId: string; from: string } };
    expect(draftJson.draft.from).toContain('press@quantmail.in');

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const schedSendRes = await fetch(`${url}/v1/mail/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerId: 'usr_founder',
        accountId: createdAccount.accountId,
        to: ['journalist@technews.example'],
        subject: 'Scheduled Press Note',
        body: 'Auto-dispatched in 1 hour.',
        draftId: draftJson.draft.draftId,
        scheduledAt: futureIso,
      }),
    });
    expect(schedSendRes.status).toBe(202);
    const schedSendJson = (await schedSendRes.json()) as { status: string; job: { status: string } };
    expect(schedSendJson.status).toBe('SCHEDULED');
    expect(schedSendJson.job.status).toBe('SCHEDULED');

    // 6. POST /v1/domains/dns-check
    const dnsRes = await fetch(`${url}/v1/domains/dns-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        domain: 'quantmail.in',
        records: {
          mx: ['10 mail.quantmail.in'],
          spf: 'v=spf1 mx -all',
          dkim: 'v=DKIM1; k=ed25519; p=MCowBQYDK2VwAyEAu8x7b5c3d1e9f0a2b4c6d8e0f1a3b5c7d9e1f3a5b7c=',
          dmarc: 'v=DMARC1; p=reject; rua=mailto:dmarc@quantmail.in',
          mtaSts: 'v=STSv1; id=2026111901',
        },
      }),
    });
    expect(dnsRes.status).toBe(200);
    const dnsJson = (await dnsRes.json()) as { ready: boolean; grade: string };
    expect(dnsJson.ready).toBe(true);
    expect(dnsJson.grade).toBe('A+');

    // 7. GET /mcp descriptors
    const mcpRes = await fetch(`${url}/mcp`);
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as {
      service: string;
      tools: Array<{ name: string; riskLevel: string; approvalRequired: boolean }>;
    };
    expect(mcpJson.service).toBe('quant-mail');
    expect(mcpJson.tools.map((t) => ({ name: t.name, riskLevel: t.riskLevel, approvalRequired: t.approvalRequired }))).toEqual([
      { name: 'mail_search', riskLevel: 'read', approvalRequired: false },
      { name: 'mail_get_thread', riskLevel: 'read', approvalRequired: false },
      { name: 'mail_summarize_thread', riskLevel: 'read', approvalRequired: false },
      { name: 'mail_create_draft', riskLevel: 'write', approvalRequired: false },
      { name: 'mail_update_thread', riskLevel: 'write', approvalRequired: false },
      { name: 'mail_send', riskLevel: 'destructive', approvalRequired: true },
      { name: 'calendar_list_events', riskLevel: 'read', approvalRequired: false },
      { name: 'calendar_create_event', riskLevel: 'write', approvalRequired: false },
      { name: 'people_search', riskLevel: 'read', approvalRequired: false },
      { name: 'people_create_contact', riskLevel: 'write', approvalRequired: false },
      { name: 'files_list', riskLevel: 'read', approvalRequired: false },
    ]);

    // 8. POST /mcp/invoke — mail_search & mail_create_draft succeed
    const mcpSearchRes = await fetch(`${url}/mcp/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        tool: 'mail_search',
        arguments: { ownerId: 'usr_founder', q: 'H200' },
      }),
    });
    expect(mcpSearchRes.status).toBe(200);
    const mcpSearchJson = (await mcpSearchRes.json()) as { ok: boolean; result: { total: number } };
    expect(mcpSearchJson.ok).toBe(true);
    expect(mcpSearchJson.result.total).toBe(1);

    const mcpDraftRes = await fetch(`${url}/mcp/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        tool: 'mail_create_draft',
        arguments: {
          ownerId: 'usr_founder',
          to: ['cto@partner.com'],
          subject: 'Quanty Drafted Follow-Up',
          body: 'Draft created via Quanty MCP write tool.',
        },
      }),
    });
    expect(mcpDraftRes.status).toBe(200);
    const mcpDraftJson = (await mcpDraftRes.json()) as { ok: boolean; result: { draft: { draftId: string } } };
    expect(mcpDraftJson.ok).toBe(true);
    expect(mcpDraftJson.result.draft.draftId).toMatch(/^dft_/);

    // 9. POST /mcp/invoke — destructive mail_send FAILS CLOSED (403 APPROVAL_REQUIRED) without grant!
    const blockedNoGrantRes = await fetch(`${url}/mcp/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        tool: 'mail_send',
        arguments: {
          ownerId: 'usr_founder',
          to: ['board@investor.com'],
          subject: 'Unapproved AI Email',
          body: 'Must NEVER send without approval grant.',
        },
      }),
    });
    expect(blockedNoGrantRes.status).toBe(403);
    const blockedNoGrant = (await blockedNoGrantRes.json()) as {
      ok: boolean;
      error: { code: string; reason: string };
      approvalCard: { toolName: string; riskLevel: string };
    };
    expect(blockedNoGrant.ok).toBe(false);
    expect(blockedNoGrant.error.code).toBe('APPROVAL_REQUIRED');
    expect(blockedNoGrant.error.reason).toBe('MISSING_GRANT');
    expect(blockedNoGrant.approvalCard.toolName).toBe('mail_send');
    expect(blockedNoGrant.approvalCard.riskLevel).toBe('destructive');
    expect(moxClient.deliveries).toHaveLength(0);

    // Forged grant MUST also fail closed with 403 APPROVAL_REQUIRED
    const blockedForgedRes = await fetch(`${url}/mcp/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        tool: 'mail_send',
        approvalGrantId: 'apr_forged_12345',
        arguments: {
          ownerId: 'usr_founder',
          to: ['board@investor.com'],
          subject: 'Forged Grant Attempt',
          body: 'Blocked!',
        },
      }),
    });
    expect(blockedForgedRes.status).toBe(403);
    const blockedForged = (await blockedForgedRes.json()) as { error: { code: string; reason: string } };
    expect(blockedForged.error.code).toBe('APPROVAL_REQUIRED');
    expect(blockedForged.error.reason).toBe('UNKNOWN_GRANT');
    expect(moxClient.deliveries).toHaveLength(0);

    // Expired grant MUST fail closed with 403 APPROVAL_REQUIRED
    const shortGrant = app.issueApprovalGrant({
      toolName: 'mail_send',
      ownerId: 'usr_founder',
      approvedBy: 'usr_founder',
      ttlMs: 1_000,
    });
    clockNow += 5_000;
    const blockedExpiredRes = await fetch(`${url}/mcp/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        tool: 'mail_send',
        approvalGrantId: shortGrant.approvalGrantId,
        arguments: {
          ownerId: 'usr_founder',
          to: ['board@investor.com'],
          subject: 'Expired Grant Attempt',
          body: 'Blocked!',
        },
      }),
    });
    expect(blockedExpiredRes.status).toBe(403);
    const blockedExpired = (await blockedExpiredRes.json()) as { error: { code: string; reason: string } };
    expect(blockedExpired.error.code).toBe('APPROVAL_REQUIRED');
    expect(blockedExpired.error.reason).toBe('GRANT_EXPIRED');

    // Valid approval grant succeeds (200) and sends via MoxClient!
    const validGrant = app.issueApprovalGrant({
      toolName: 'mail_send',
      ownerId: 'usr_founder',
      approvedBy: 'usr_founder',
      ttlMs: 60_000,
    });
    const approvedSendRes = await fetch(`${url}/mcp/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        tool: 'mail_send',
        approvalGrantId: validGrant.approvalGrantId,
        arguments: {
          ownerId: 'usr_founder',
          to: ['board@investor.com'],
          subject: 'Approved Q4 Sovereign Launch Update',
          body: 'QuantMail Wave 1 is verified and ready.',
        },
      }),
    });
    expect(approvedSendRes.status).toBe(200);
    const approvedSend = (await approvedSendRes.json()) as {
      ok: boolean;
      tool: string;
      result: { status: string; delivery: { status: string } };
    };
    expect(approvedSend.ok).toBe(true);
    expect(approvedSend.tool).toBe('mail_send');
    expect(approvedSend.result.status).toBe('SENT');
    expect(approvedSend.result.delivery.status).toBe('ACCEPTED');
    expect(moxClient.deliveries).toHaveLength(1);
    expect(moxClient.deliveries[0]?.request.to).toEqual(['board@investor.com']);

    // Replaying the consumed single-use grant MUST fail closed with 403 APPROVAL_REQUIRED!
    const replayRes = await fetch(`${url}/mcp/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        tool: 'mail_send',
        approvalGrantId: validGrant.approvalGrantId,
        arguments: {
          ownerId: 'usr_founder',
          to: ['board@investor.com'],
          subject: 'Replayed Grant Attempt',
          body: 'Must be blocked!',
        },
      }),
    });
    expect(replayRes.status).toBe(403);
    const replayJson = (await replayRes.json()) as { error: { code: string; reason: string } };
    expect(replayJson.error.code).toBe('APPROVAL_REQUIRED');
    expect(replayJson.error.reason).toBe('GRANT_ALREADY_USED');
    expect(moxClient.deliveries).toHaveLength(1);
  });

  it('serves Flagship 4-Pane Obsidian Webmail UI at GET / and enforces thread state mutations (GET/PATCH/snooze + 403 cross-owner)', async () => {
    const app = createQuantMailServer();
    const { url } = await app.listen(0, '127.0.0.1');

    try {
      // 1. Flagship 4-pane Obsidian UI at GET /
      const htmlRes = await fetch(`${url}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-type')).toContain('text/html');
      const html = await htmlRes.text();
      expect(html).toContain('data-architecture="4-pane-outlook-benchmark"');
      expect(html).toContain('viewport-fit=cover');
      expect(html).toContain('#090A0E');
      expect(html).toContain('#FF7A00');
      expect(html).toContain('inline-reply-body');
      expect(html).toContain('touchstart');
      expect(html).not.toMatch(/rotten tomatoes|faire|roundcube/i);

      // 2. Ingest thread -> GET single thread -> PATCH flag/unread/archive -> flaggedOnly filter -> snooze
      const ing = await fetch(`${url}/v1/mail/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ownerId: 'usr_ui',
          accountId: 'acc_ui',
          from: 'Investor <vc@fund.example>',
          to: ['founder@quantmail.in'],
          subject: 'QuantMail Flagship Review',
          body: 'Testing live 4-pane Obsidian UI thread state mutations.',
        }),
      });
      expect(ing.status).toBe(201);
      const { thread } = (await ing.json()) as { thread: { threadId: string; flagged: boolean; unread: boolean } };
      expect(thread.flagged).toBe(false);
      expect(thread.unread).toBe(true);

      const getRes = await fetch(`${url}/v1/mail/threads/${encodeURIComponent(thread.threadId)}?ownerId=usr_ui`);
      expect(getRes.status).toBe(200);

      // Cross-owner PATCH fails closed 403
      const hijackRes = await fetch(`${url}/v1/mail/threads/${encodeURIComponent(thread.threadId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerId: 'usr_attacker', folder: 'TRASH' }),
      });
      expect(hijackRes.status).toBe(403);

      // Owner flags & marks read
      const patchRes = await fetch(`${url}/v1/mail/threads/${encodeURIComponent(thread.threadId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerId: 'usr_ui', flagged: true, unread: false }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { thread: { flagged: boolean; unread: boolean } };
      expect(patched.thread.flagged).toBe(true);
      expect(patched.thread.unread).toBe(false);

      // flaggedOnly=true filter returns it
      const flaggedListRes = await fetch(`${url}/v1/mail/threads?ownerId=usr_ui&flaggedOnly=true`);
      const flaggedList = (await flaggedListRes.json()) as { total: number };
      expect(flaggedList.total).toBe(1);

      // Snooze route works
      const snoozeRes = await fetch(`${url}/v1/mail/threads/${encodeURIComponent(thread.threadId)}/snooze`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ownerId: 'usr_ui',
          snoozeUntil: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      });
      expect(snoozeRes.status).toBe(200);
      const snoozed = (await snoozeRes.json()) as { thread: { folder: string } };
      expect(snoozed.thread.folder).toBe('SNOOZED');
    } finally {
      await app.close();
    }
  });
});
